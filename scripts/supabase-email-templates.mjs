#!/usr/bin/env node
// The Supabase Auth email templates, in the design of every email the API
// sends (supabaseEmailTemplates in src/email.mjs). Supabase keeps its own copy
// in the dashboard, so these files are what to paste there:
//
//   node scripts/supabase-email-templates.mjs --write   rewrite the files
//   (pnpm run docs:email-templates)
//
// test/email.test.mjs fails when a committed file is behind the code.

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { supabaseEmailTemplates } from '../src/email.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const TEMPLATES_DIR = 'docs/supabase-email-templates'

// One file a template: the subject first, as a comment Supabase's template
// engine drops, then the body. Keyed by file name.
export function renderTemplateFiles() {
  const files = {}
  for (const [name, { subject, html }] of Object.entries(supabaseEmailTemplates())) {
    const file = `${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}.html`
    files[file] = `<!-- Subject: ${subject} -->\n${html}\n`
  }
  return files
}

function main() {
  const files = renderTemplateFiles()
  if (!process.argv.includes('--write')) {
    for (const [file, body] of Object.entries(files)) process.stdout.write(`==> ${file}\n${body}\n`)
    return
  }
  mkdirSync(path.join(ROOT, TEMPLATES_DIR), { recursive: true })
  for (const [file, body] of Object.entries(files)) {
    writeFileSync(path.join(ROOT, TEMPLATES_DIR, file), body)
    console.log(`wrote ${TEMPLATES_DIR}/${file}`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
