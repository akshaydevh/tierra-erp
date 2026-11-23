# Peeling reader

Sends new weighments from the peeling-area weighing PC to the Tierra backend, every 5 minutes.

- Runs on the factory file server `SERVER` as a Windows scheduled task (`TierraPeelingReader`, SYSTEM account).
- Reads `T_Trans_Final` in database `RL_RDWB` on `192.168.1.61` with the read-only login `tierra_ro`. SELECT only.
- Posts to `POST /ingest/peeling` with the header `x-ingest-key` (the backend's `PEELING_INGEST_KEY`).
- Each run sends new rows first, then spends up to 4 minutes sending past rows (oldest first) until all history is in.
- Remembers its place in `state.json`, and moves on only after the backend confirms a batch.
- The weighing PC is switched off after each day's peeling. The reader logs that once, retries after 5, 10, then
  every 15 minutes, and carries on when the PC is back. A refused password or key waits 60 minutes and logs each time.
- Reports its state with every run (`peeling_readers` on the backend): PC on or off and since when, how far live and
  history have got, last error. A stale `last_seen_at` means the reader itself has stopped.
- Ask the plant to keep the PC on for 10 minutes after the last weighment, so the day's final rows are sent the same day.

Files on the server, in `C:\ProgramData\TierraPeeling`: `reader.ps1`, `config.json`, `secrets.bin`
(password and key, encrypted for that machine), `state.json`, `reader.log`.

Install: copy this folder to the server, open PowerShell as administrator, run
`powershell -ExecutionPolicy Bypass -File install.ps1`. Remove: `uninstall.ps1`.

Known limits: the database link is unencrypted (SQL Server 2014 RTM cannot do modern TLS), so the
read-only password crosses the factory LAN in the clear. The reader stops if `SERVER` or the peeling PC is off.
