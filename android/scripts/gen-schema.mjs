// Regenerates src/schema.js from schema.sql (run after editing schema.sql): node scripts/gen-schema.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const sql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '');
const stmts = sql.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
writeFileSync(new URL('../src/schema.js', import.meta.url), '// Generated from schema.sql by scripts/gen-schema.mjs. The Worker applies it on first request, so a fresh deploy needs no manual database step.\nexport const SCHEMA = ' + JSON.stringify(stmts, null, 1) + ';\n');
