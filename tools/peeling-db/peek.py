"""Read-only look at the peeling-area weighing database (RL_RDWB on PEELING-AREA).

Lists every table and view with row count and columns, and saves it outside the repo.
Runs SELECT statements only. Password comes from PEELING_DB_PASSWORD or a prompt.

  ~/tierra-data/mssql-venv/bin/python tools/peeling-db/peek.py
"""
import argparse
import getpass
import json
import os
import pathlib
import sys
import time

import pymssql

p = argparse.ArgumentParser()
p.add_argument('--host', default='192.168.1.61')
p.add_argument('--port', default=1433, type=int)
p.add_argument('--db', default='RL_RDWB')
p.add_argument('--user', default='tierra_ro')
p.add_argument('--no-encrypt', action='store_true',
               help='connect without TLS (the 2014 server cannot do modern TLS); password crosses the LAN unprotected')
p.add_argument('--sample', help='also print the newest 5 rows of this table or view')
a = p.parse_args()

pw = os.environ.get('PEELING_DB_PASSWORD') or getpass.getpass(f'Password for {a.user}: ')
try:
    conn = pymssql.connect(server=a.host, port=a.port, user=a.user, password=pw,
                           database=a.db, login_timeout=10, timeout=30, as_dict=True,
                           **({'encryption': 'off'} if a.no_encrypt else {}))
except pymssql.Error as e:
    sys.exit(f'CONNECT FAILED: {e}')
cur = conn.cursor()

cur.execute("SELECT @@VERSION AS v")
print(cur.fetchone()['v'].splitlines()[0])

cur.execute("""SELECT TABLE_SCHEMA s, TABLE_NAME t, TABLE_TYPE k
               FROM INFORMATION_SCHEMA.TABLES ORDER BY TABLE_TYPE, TABLE_NAME""")
objs = cur.fetchall()
cur.execute("""SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE d
               FROM INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_NAME, ORDINAL_POSITION""")
cols = {}
for r in cur.fetchall():
    cols.setdefault(r['t'], []).append(f"{r['c']}:{r['d']}")

out = []
for o in ([] if a.sample else objs):
    try:
        cur.execute(f"SELECT COUNT(*) AS n FROM [{o['s']}].[{o['t']}]")
        n = cur.fetchone()['n']
    except pymssql.Error as e:
        n = f'error: {str(e)[:60]}'
    out.append({'name': o['t'], 'type': o['k'], 'rows': n, 'columns': cols.get(o['t'], [])})
    print(f"{o['k'][:5]:5} {o['t']:40} {n!s:>10}  {len(cols.get(o['t'], []))} cols")

if a.sample:
    cur.execute(f"SELECT TOP 5 * FROM [{a.sample}] ORDER BY 1 DESC")
    for r in cur.fetchall():
        print(json.dumps({k: v for k, v in r.items() if v not in (None, '', 0, 0.0)}, default=str))
    cur.execute(f"SELECT MIN(Create_Date) a, MAX(Create_Date) b FROM [{a.sample}]") if a.sample == 'T_Trans_Final' else None
    print(cur.fetchone() if a.sample == 'T_Trans_Final' else '')
    sys.exit()

d = pathlib.Path.home() / 'tierra-data' / 'peeling'
d.mkdir(parents=True, exist_ok=True)
f = d / f"schema-{time.strftime('%Y%m%d-%H%M%S')}.json"
f.write_text(json.dumps(out, indent=1, default=str))
print('saved', f)
