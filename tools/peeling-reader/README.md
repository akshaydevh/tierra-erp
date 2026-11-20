# Peeling reader

Sends new weighments from the peeling-area weighing PC to the Tierra backend, every 5 minutes.

- Runs on the factory file server `SERVER` as a Windows scheduled task (`TierraPeelingReader`, SYSTEM account).
- Reads `T_Trans_Final` in database `RL_RDWB` on `192.168.1.61` with the read-only login `tierra_ro`. SELECT only.
- Posts to `POST /ingest/peeling` with the header `x-ingest-key` (the backend's `PEELING_INGEST_KEY`).
- Starts from the newest row at install time; no history is sent.
- Remembers its place in `state.json`, and moves on only after the backend confirms a batch.

Files on the server, in `C:\ProgramData\TierraPeeling`: `reader.ps1`, `config.json`, `secrets.bin`
(password and key, encrypted for that machine), `state.json`, `reader.log`.

Install: copy this folder to the server, open PowerShell as administrator, run
`powershell -ExecutionPolicy Bypass -File install.ps1`. Remove: `uninstall.ps1`.

Known limits: the database link is unencrypted (SQL Server 2014 RTM cannot do modern TLS), so the
read-only password crosses the factory LAN in the clear. The reader stops if `SERVER` or the peeling PC is off.
