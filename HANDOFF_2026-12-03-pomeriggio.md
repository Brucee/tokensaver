# Handoff Sessione — Verifiche post 1.0.10, pulizia password in settings.json, release tokenSaver 1.0.11

Segue `HANDOFF_2026-12-03.md`.

## Dove eravamo
L'utente ha ripreso dall'handoff della mattina: verifiche dopo il riavvio (Search senza `cwd`, Sql locale), poi
pulizia delle regole di permesso con la password MySQL in chiaro, poi i punti rimandati (matcher sugli hook, test del
retry di Edit) e infine la release 1.0.11.

## Decisioni prese + cosa è stato fatto
- Verifica 1: Search con path relativo senza `cwd` risolve `C:\laragon\www\tokensaver`. Non distingue MCP roots da
  `process.cwd()` (qui coincidono). L'utente ha deciso di NON aggiungere un log temporaneo in `sessionCwd`.
- Verifica 2: Sql `mysql://root@localhost/` + `SELECT CURRENT_USER()` → `root@localhost`, MySQL 5.7.24.
- `C:\Users\USER\.claude\settings.json`: rimosse da `permissions.allow` 22 regole con la password MySQL reale
  (comandi `mysql -u root -p…` su `debereca_gest`/`meneghetti_app` + un `php -r password_hash`) e 2 con
  `-p'password'` letterale. Da 38 a 14 regole. Backup temporaneo cancellato su richiesta.
- Hook (`hooks/hooks.json`): PreToolUse con matcher
  `Read|Grep|Glob|Edit|Write|NotebookEdit|apply_patch|Task|Agent|Bash|PowerShell|mcp__.*__(Search|Edit|Sql)`;
  PostToolUse rimosso (opzione A scelta dall'utente). Motivo: ~0,47 s per ogni avvio di node; PostToolUse faceva solo
  la scansione incrementale dei risparmi, già fatta da UserPromptSubmit/PreToolUse/Stop/SubagentStop. Effetto
  accettato: la status line si aggiorna meno spesso durante un turno.
- `src/tools/edit.mjs`: `writeFileRetry(path, data, write = writeFileSync)` ora esportata con writer iniettabile.
- `test/bugfixes-110.test.mjs`: 4 test nuovi (retry EBUSY, resa dopo 3 retry, ENOENT immediato, matcher/PostToolUse).
- Release 1.0.11: commit `bf4741c` su `dev`, snapshot `3726b11` "tokenSaver 1.0.11" su `origin/main` con tag
  `v1.0.11` (push lanciato dall'utente). `CHANGELOG.md` aggiornato solo in locale (gitignored).
  Plugin aggiornato con `/tokensaver:update` (1.0.10 → 1.0.11): serve il riavvio.

## File chiave per la prossima sessione
- `C:\laragon\www\tokensaver\hooks\hooks.json` — matcher PreToolUse, PostToolUse assente
- `C:\laragon\www\tokensaver\src\hooks\session-hook.mjs` — il `case "PostToolUse"` (riga ~397) è ora codice morto, lasciato
- `C:\laragon\www\tokensaver\test\bugfixes-110.test.mjs` — test di regressione dicembre
- File piano: nessuno
- File di memory toccati: nessuno

## Stato in esecuzione
- Processi in background: nessuno
- Dev server / porte: nessuno
- Worktree / branch aperti: nessuno; `dev` ha lo stesso albero di `origin/main`. Non tracciati:
  `INSTALLAZIONE-CLAUDE-MEM.md`, `REPORT-FAILED-CODEMODE.md`, `REPORT-UTILIZZO.md`

## Verifica — come confermare che tutto funziona ancora
- `npm test` — 275 pass, 0 fail, 4 skip (DuckDB). Non lanciarlo in parallelo a `doctor`: una volta è uscito con exit 1 senza test falliti
- `node scripts/tokensaver.mjs doctor` — `"ok": true`, `failures: 0`
- `git ls-remote origin main v1.0.11` — entrambi `3726b11`
- Dopo il riavvio: una chiamata `REPL` o WebFetch non deve più produrre messaggi dell'hook tokenSaver; Bash sì

## Rimandato + domande aperte
- Aperto: non verificato se Claude Code passa le MCP roots al server (l'utente ha rinunciato al log per ora).
- Aperto: non verificato che Codex accetti la regex del matcher in `hooks.json`; su Codex i plugin hook vanno
  ri-approvati in `/hooks` perché `hooks.json` è cambiato.
- Rimandato: rimuovere il `case "PostToolUse"` morto in `session-hook.mjs` — l'utente non l'ha chiesto.

## Riparti da qui
Riavvia Claude Code e verifica che i tool fuori dal matcher (REPL, WebFetch, MCP claude-mem) non avviino più l'hook tokenSaver.
