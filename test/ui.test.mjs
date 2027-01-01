import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages } from 'shiki/langs'
import { languageOf } from '../src/renderer/languages.ts'
import { splitDiagram } from '../src/shared/diagram.ts'

test('detecta el lenguaje por nombre, extensión o primera línea', () => {
  const cases = {
    typescript: 'a.ts a.mts a.cts x.d.ts',
    tsx: 'a.tsx',
    jsx: 'a.jsx',
    javascript: 'a.js a.mjs a.cjs',
    java: 'A.java',
    kotlin: 'A.kt build.gradle.kts',
    groovy: 'build.gradle Jenkinsfile',
    python: 'a.py a.pyi BUILD.bazel',
    go: 'a.go go.mod',
    rust: 'a.rs',
    toml: 'Cargo.toml Cargo.lock',
    ruby: 'a.rb Gemfile a.gemspec',
    php: 'a.php',
    blade: 'a.blade.php',
    c: 'a.c a.h',
    cpp: 'a.cpp a.cc a.hpp',
    csharp: 'A.cs',
    swift: 'A.swift',
    scala: 'A.scala build.sbt',
    elixir: 'a.ex a.exs',
    docker: 'Dockerfile Dockerfile.dev api.dockerfile',
    make: 'Makefile a.mk',
    shellscript: 'a.sh .zshrc .bashrc .profile .envrc',
    dotenv: '.env .env.local',
    json: 'a.json package-lock.json',
    jsonc: 'tsconfig.json tsconfig.build.json',
    yaml: 'a.yml a.yaml .github/workflows/build.yml',
    xml: 'pom.xml A.csproj a.svg',
    html: 'a.html a.htm',
    css: 'a.css',
    scss: 'a.scss',
    vue: 'A.vue',
    svelte: 'A.svelte',
    sql: 'a.sql',
    graphql: 'a.graphql a.gql',
    terraform: 'a.tf',
    proto: 'a.proto',
    markdown: 'README.md',
    mermaid: 'a.mmd',
    plaintext: 'LICENSE a.txt a.unknown',
  }
  for (const [lang, files] of Object.entries(cases)) {
    for (const f of files.split(' ')) assert.equal(languageOf(`src/${f}`), lang, f)
  }
  assert.equal(languageOf('bin/run', '#!/usr/bin/env bash\necho'), 'shellscript')
  assert.equal(languageOf('bin/run', '#!/usr/bin/env python3'), 'python')
})

test('todas las gramáticas cargan y colorean con el motor de la app', async () => {
  const hl = await createHighlighterCore({ themes: [], langs: [], engine: createJavaScriptRegexEngine() })
  const broken = []
  for (const [id, load] of Object.entries(bundledLanguages)) {
    try {
      await hl.loadLanguage(load)
      hl.codeToTokensBase('class A { x = "1" } // y\n# <a b="c">\n', { lang: id, theme: 'none' })
    } catch (e) {
      broken.push(`${id}: ${e.message.slice(0, 120)}`)
    }
  }
  assert.deepEqual(broken, [])
})

test('separa un diff de diagrama en el antes y el después', () => {
  assert.deepEqual(splitDiagram(' flowchart LR\n   A --> B\n-  B --> C\n+  B --> D'), {
    before: 'flowchart LR\n  A --> B\n  B --> C',
    after: 'flowchart LR\n  A --> B\n  B --> D',
  })
  assert.deepEqual(splitDiagram('flowchart LR\n+A --> B'), { before: null, after: 'flowchart LR\nA --> B' })
})
