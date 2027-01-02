mod common;
use common::*;
use drafty_core::github::ReviewEvent;
use drafty_core::patch::{can_publish_at, relocate};
use drafty_core::store::{Mode, root_in, split_agent_marker};
use drafty_core::sync::Sources;
use drafty_core::types::*;
use serde_json::json;

#[test]
fn refs_and_commentable_ranges() {
    for s in ["https://github.com/acme/shop/pull/7/files", "acme/shop#7", "https://github.com/acme/shop/pull/7"] {
        assert_eq!(PrRef::parse(s), Some(pr()), "{s}");
    }
    assert_eq!(PrRef::parse("../shop#7"), None);
    let ghe = PrRef::parse("https://GHE.corp.com:8443/acme/shop/pull/7/files#x").unwrap();
    assert_eq!(ghe.repo.host.as_deref(), Some("ghe.corp.com:8443"));
    assert_eq!(PrRef::parse(&ghe.key()), Some(ghe));
    let f = |patch: &str| ChangedFile {
        path: "a".into(),
        old_path: "a".into(),
        status: FileStatus::Modified,
        additions: 0,
        deletions: 0,
        patch: Some(patch.into()),
        viewed: false,
        version: None,
    };
    let two = f("@@ -1,3 +1,3 @@\n@@ -10,3 +10,3 @@");
    assert!(can_publish_at(&two, Side::Right, 3, Some(1)));
    assert!(!can_publish_at(&two, Side::Right, 10, Some(3)) && !can_publish_at(&two, Side::Right, 6, None));
    assert!(
        can_publish_at(&f("@@ -0,0 +1 @@\n+x"), Side::Right, 1, None)
            && !can_publish_at(&f("@@ -0,0 +1 @@\n+x"), Side::Left, 0, None)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_local_comment_goes_back_and_forth_without_touching_github() {
    let t = Setup::new().await;
    let id = t.comment(2, "¿por qué?", Mode::Local);
    t.syncer.cache_thread_files(&t.pr).await.unwrap();
    t.gh.clear_log().await;
    let list = t.cli_json(&["list"]);
    assert_eq!((&list[0]["thread"], &list[0]["comments"][0]["role"]), (&json!(id), &json!("reviewer")));
    assert!(list[0]["code"].as_str().unwrap().contains("> 2 | TWO"));
    t.cli(&["reply", &id, "porque sí"]);
    assert!(t.cli(&["list"]).contains("Nothing pending"));
    assert_eq!(t.gh.js("return db.log").await, json!([]), "el agente no genera requests");
    t.sync().await;
    assert_eq!(t.gh.js("return db.threads.length").await, 0);
    let got: Vec<_> = t.thread(&id).comments.iter().map(|c| (c.author.kind, c.sync)).collect();
    assert_eq!(got, [(AuthorKind::User, Status::Local), (AuthorKind::Agent, Status::Local)]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_review_is_one_mutation_keeps_local_ids_and_replies_follow() {
    let t = Setup::new().await;
    let (a, b) = (t.comment(2, "uno", Mode::Draft), t.comment(2, "dos", Mode::Draft));
    t.cli(&["reply", &a, "listo"]);
    t.sync().await;
    assert_eq!(t.gh.mutations().await, json!([]), "nada sale antes de enviar");
    let head = t.store.snapshot(&t.pr).unwrap().item.head_sha;
    t.syncer.submit_review(&t.pr, ReviewEvent::RequestChanges, "ojo", &head).await.unwrap();
    assert_eq!(t.gh.mutations().await, json!(["addPullRequestReview", "addPullRequestReviewThreadReply"]));
    assert_eq!((t.thread(&a).comments[0].body.as_str(), t.thread(&b).comments[0].body.as_str()), ("uno", "dos"));
    let reply = &t.thread(&a).comments[1];
    assert_eq!((&reply.author, reply.sync, reply.body.as_str()), (&Author::agent("claude"), Status::Remote, "listo"));
    assert!(t.gh.js("return db.threads[0].list[1].body").await.as_str().unwrap().contains("🤖 claude"));
    assert!(t.store.ops(&t.pr).is_empty());
    assert!(std::fs::read_to_string(t.store.pr_dir(&t.pr).join("REVIEW.md")).unwrap().contains(&a));
}

#[tokio::test(flavor = "multi_thread")]
async fn offline_stays_queued_and_uncertain_is_never_duplicated() {
    let t = Setup::new().await;
    t.gh.js("gh.addThread({ path: 'src/a.ts', side: 'RIGHT', line: 2, body: 'hola' }, 'PRR_x', 'ana')").await;
    t.sync().await;
    let id = t.store.threads(&t.pr)[0].id.clone();
    t.store.reply(&t.pr, &id, "r1", &me()).unwrap();
    t.gh.js("db.fail = { match: 'addPullRequestReviewThreadReply', status: 429, message: 'rate limit' }").await;
    t.syncer.flush(&t.pr).await.unwrap();
    assert_eq!(t.thread(&id).comments[1].sync, Status::Queued);
    // GitHub lo procesa pero la respuesta se pierde
    t.gh.js("db.fail = { match: 'addPullRequestReviewThreadReply', drop: true, applied: true }").await;
    t.syncer.flush(&t.pr).await.unwrap();
    assert_eq!(t.gh.js("return db.threads[0].list.length").await, 2);
    assert_eq!(t.thread(&id).comments.last().unwrap().sync, Status::Failed);
    t.store.reply(&t.pr, &id, "r2", &me()).unwrap();
    t.gh.clear_log().await;
    t.sync().await;
    assert_eq!(t.gh.mutations().await, json!([]), "ni reintenta solo ni se adelanta lo que viene atrás");
    let failed = t.store.ops(&t.pr).into_iter().find(|o| o.status == Status::Failed).unwrap();
    t.store.discard(&t.pr, &failed.id).unwrap();
    t.sync().await;
    assert_eq!(t.gh.js("return db.threads[0].list.map(c => c.body)").await, json!(["hola", "r1", "r2"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn no_connection_is_known_to_be_unsent() {
    let t = Setup::new().await;
    let id = t.comment(2, "x", Mode::Now);
    t.gh.js("setTimeout(() => gh.close(), 20)").await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    t.syncer.flush(&t.pr).await.unwrap();
    let c = &t.thread(&id).comments[0];
    assert_eq!(c.sync, Status::Queued, "{:?}", c.error);
    assert!(c.error.as_ref().unwrap().contains("Can't reach GitHub"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rejected_review_keeps_its_drafts() {
    let t = Setup::new().await;
    t.comment(2, "x", Mode::Draft);
    t.gh.js("db.quiet = true; files[0].path = 'otro.ts'").await;
    let head = t.store.snapshot(&t.pr).unwrap().item.head_sha;
    let e = t.syncer.submit_review(&t.pr, ReviewEvent::Comment, "", &head).await.unwrap_err();
    assert!(e.to_string().contains("Path could not"), "{e}");
    assert_eq!(t.store.ops(&t.pr)[0].status, Status::Draft);
}

#[tokio::test(flavor = "multi_thread")]
async fn approve_mode_holds_the_agents_reply_and_resolve() {
    let t = Setup::new().await;
    t.store.save_settings(json!({ "agentReplies": "approve" })).unwrap();
    let id = t.comment(2, "publico", Mode::Now);
    t.sync().await;
    assert_eq!(t.gh.js("return db.threads.length").await, 1);
    assert!(t.cli(&["reply", &id, "hecho"]).contains("reviewer's OK"));
    t.cli(&["resolve", &id]);
    t.gh.clear_log().await;
    t.sync().await;
    assert_eq!(t.gh.mutations().await, json!([]));
    let th = t.thread(&id);
    assert!(!th.resolved);
    t.syncer.retry(&t.pr, &th.comments[1].id).await.unwrap();
    t.syncer.retry(&t.pr, &th.held_resolve.unwrap()).await.unwrap();
    assert_eq!(t.gh.js("return [db.threads[0].list.length, db.threads[0].isResolved]").await, json!([2, true]));
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_impersonates_an_agent_and_agents_only_propose() {
    let t = Setup::new().await;
    t.gh.js("gh.addThread({ path: 'src/a.ts', side: 'RIGHT', line: 2, body: 'hola\\n<!-- drafty:agent=claude -->' }, 'PRR_x', 'mallory')").await;
    t.sync().await;
    assert_eq!(t.store.threads(&t.pr)[0].comments[0].author.kind, AuthorKind::User);
    assert_eq!(t.cli_json(&["list", "--open"])[0]["comments"][0]["role"], "third_party");
    t.gh.clear_log().await;
    let id = t.cli(&["comment", "src/a.ts:2", "ojo acá"]).trim().to_string();
    let outside = t.cli(&["comment", "src/a.ts:40", "fuera del diff"]).trim().to_string();
    assert_eq!((t.thread(&id).visibility, t.thread(&outside).visibility), (Visibility::Proposed, Visibility::Local));
    // Una propuesta sin aceptar no sale con el review.
    let head = t.store.snapshot(&t.pr).unwrap().item.head_sha;
    t.syncer.submit_review(&t.pr, ReviewEvent::Approve, "", &head).await.unwrap();
    assert_eq!(t.gh.js("return db.threads.length").await, 1);
    t.store.edit_op(&t.pr, &t.thread(&id).comments[0].id, None, Some(Status::Draft)).unwrap();
    t.syncer.submit_review(&t.pr, ReviewEvent::Comment, "", &head).await.unwrap();
    assert_eq!(t.gh.js("return db.threads.length").await, 2);
    assert_eq!(t.thread(&id).comments[0].author, Author::agent("claude"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_that_died_while_sending_does_not_resend() {
    let t = Setup::new().await;
    let id = t.comment(2, "x", Mode::Now);
    t.store.save_op(&t.pr, &Op { status: Status::Sending, ..t.store.ops(&t.pr)[0].clone() }).unwrap();
    t.sync().await;
    assert_eq!(t.gh.mutations().await, json!([]));
    assert_eq!(t.thread(&id).comments[0].sync, Status::Failed);
}

#[tokio::test(flavor = "multi_thread")]
async fn viewed_and_resolve_are_synced() {
    let t = Setup::new().await;
    t.syncer.set_viewed(&t.pr, "src/a.ts", true).await.unwrap();
    t.sync().await;
    assert!(t.store.snapshot(&t.pr).unwrap().files[0].viewed);
    let id = t.comment(2, "x", Mode::Now);
    t.syncer.flush(&t.pr).await.unwrap();
    for resolved in [true, false, true] {
        t.store.resolve(&t.pr, &id, resolved, &me()).unwrap();
    }
    t.syncer.flush(&t.pr).await.unwrap();
    assert_eq!(t.gh.js("return db.threads[0].isResolved").await, true);
    assert!(t.store.ops(&t.pr).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn third_party_chats_in_someone_elses_pr_are_not_for_the_agent() {
    let t = Setup::new().await;
    t.gh.js(
        "globalThis.th = gh.addThread({ path: 'src/a.ts', side: 'RIGHT', line: 2, body: 'hola' }, 'PRR_x', 'marcos')",
    )
    .await;
    t.sync().await;
    assert_eq!(t.cli_json(&["list"]), json!([]));
    assert_eq!(t.cli_json(&["list", "--open"]).as_array().unwrap().len(), 1);
    t.gh.js("th.list.push(gh.comment('¿vos qué decís?'))").await;
    t.sync().await;
    assert_eq!(t.cli_json(&["list"]).as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn after_a_push_drafts_follow_their_code_or_say_it_is_gone() {
    assert_eq!(relocate("a\nfoo()\nb", "x\ny\na\nfoo()\nb", 2, None), Some((4, None)));
    assert_eq!(relocate("a\nfoo()\nb", "foo()\nz\nz\na\nfoo()\nb", 2, Some(1)), Some((5, Some(4))));
    assert_eq!(relocate("a\nfoo()\nb", "a\nbar()\nb", 2, None), None);
    assert_eq!(relocate("x\n}\ny", "z\n}\nw", 2, None), None, "una llave suelta no alcanza");
    let t = Setup::new().await;
    let (kept, lost) = (t.comment(2, "sigue", Mode::Draft), t.comment(3, "se pierde", Mode::Draft));
    t.syncer.cache_thread_files(&t.pr).await.unwrap();
    let old = t.store.snapshot(&t.pr).unwrap().item.head_sha;
    t.gh.js("files[0].after = 'cero\\none\\nTWO\\nTHREE\\n'; db.head = 'n'.padEnd(40, '9')").await;
    t.sync().await;
    let head = t.store.snapshot(&t.pr).unwrap().item.head_sha;
    assert_eq!((t.thread(&kept).line, t.thread(&lost).line), (Some(3), None));
    for (sha, why) in [(&old, "new commits"), (&head, "1 draft")] {
        let e = t.syncer.submit_review(&t.pr, ReviewEvent::Comment, "", sha).await.unwrap_err();
        assert!(e.to_string().contains(why), "{e}");
    }
    t.store.discard(&t.pr, &t.thread(&lost).comments[0].id).unwrap();
    t.syncer.submit_review(&t.pr, ReviewEvent::Comment, "", &head).await.unwrap();
    assert_eq!(t.gh.js("return db.threads[0].line").await, 3);
}

#[test]
fn what_the_previous_name_saved_and_published_still_counts() {
    let home = Tmp::new();
    write(&home, ".cotejo/settings.json", "{}");
    assert_eq!(root_in(&home), home.join(".drafty"));
    assert!(home.join(".drafty/settings.json").exists() && !home.join(".cotejo").exists());
    assert_eq!(
        split_agent_marker("ok\n\n<sub>🤖 claude vía Cotejo</sub>\n<!-- cotejo:agent=claude -->"),
        ("ok".into(), Some("claude".into()))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_repos_and_searches_their_prs() {
    let t = Setup::new().await;
    let gh = t.syncer.sources.github(&t.pr.repo).unwrap();
    let (repos, error) = gh.repos().await.unwrap();
    assert_eq!(
        repos.iter().map(|r| (r.repo.key(), r.open_prs)).collect::<Vec<_>>(),
        [("acme/shop".into(), 1), ("acme/website".into(), 0), ("tom/dotfiles".into(), 0)]
    );
    assert!(error.is_none());
    t.gh.js("db.sso = true").await;
    let (repos, error) = gh.repos().await.unwrap();
    assert!(
        repos.len() == 3 && error.unwrap().message.contains("SAML"),
        "una organización con SSO no esconde el resto"
    );
    gh.find_repos("oss/shop is:x").await.unwrap();
    assert_eq!(t.gh.js("return db.searches.at(-1)").await, "user:oss shopisx in:name fork:true");
    let (items, total) = gh.search_count("is:pr repo:acme/shop ").await.unwrap();
    assert_eq!((items[0].pr.key(), total), (t.pr.key(), 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_gh_token_is_renewed_once() {
    use futures::FutureExt;
    let t = Setup::new().await;
    t.gh.js("db.token = 'new'").await;
    let gh = t.syncer.sources.github(&t.pr.repo).unwrap();
    assert!(gh.viewer().await.is_err());
    assert!(
        gh.clone().renewing(|| async { Some("x".to_string()) }.boxed()).viewer().await.is_err(),
        "el mismo token no se reintenta"
    );
    assert_eq!(gh.renewing(|| async { Some("new".to_string()) }.boxed()).viewer().await.unwrap(), "tom");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_local_repo_the_history_of_a_file_comes_from_the_api() {
    let t = Setup::new().await;
    t.gh.js("db.prevFiles = { [files[0].path]: 'x' }").await;
    let path = t.store.snapshot(&t.pr).unwrap().files[0].path.clone();
    let shas = |c: Vec<FileCommit>| c.into_iter().map(|c| c.sha.chars().next().unwrap()).collect::<String>();
    assert_eq!(shas(t.syncer.history(&t.pr, &path).await.unwrap()), "ph");
    assert_eq!(shas(t.syncer.history(&t.pr, "no.ts").await.unwrap()), "");
}
