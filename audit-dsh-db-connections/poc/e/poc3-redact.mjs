/** PoC 3：历史脱敏的漏网样本（Mongo 命令、注释里的密码、连接串）。 */
import { redactHistoryText } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/history.ts'

const samples = [
  ['sql', "ALTER USER 'app'@'%' IDENTIFIED BY 'p@ss-1'"],
  ['sql', "SET PASSWORD FOR 'app'@'%' = 'p@ss-2'"],
  ['sql', "CREATE USER u IDENTIFIED WITH mysql_native_password AS '*ABCDEF'"],
  ['sql', "ALTER ROLE app WITH ENCRYPTED PASSWORD 'pg-pass'"],
  ['sql', "GRANT ALL ON *.* TO 'u'@'%' IDENTIFIED BY PASSWORD '*HASH'"],
  ['sql', '-- 密码是 hunter2\nSELECT 1'],
  ['sql', "/* password: hunter2 */ SELECT 1"],
  ['sql', "SELECT 'mysql://root:hunter2@db.example.com/app'"],
  ['sql', "ALTER SYSTEM SET db_user_namespace = 1; -- host=db password=hunter2"],
  ['redis-command', 'AUTH hunter2'],
  ['redis-command', 'HELLO 3 AUTH default hunter2'],
  ['redis-command', 'CONFIG SET requirepass hunter2'],
  ['redis-command', 'ACL SETUSER app >hunter2 ~* +@all'],
  ['redis-command', 'MIGRATE 10.0.0.9 6379 key 0 5000 AUTH hunter2'],
  ['mongo', 'db.createUser({ user: "app", pwd: "hunter2", roles: [] })'],
  ['mongo', 'db.changeUserPassword("app", "hunter2")'],
  ['mongo', '{"updateUser":"app","pwd":"hunter2"}'],
]

for (const [kind, text] of samples) {
  const out = redactHistoryText(text, kind)
  const leaked = out.includes('hunter2') || out.includes('p@ss') || out.includes('pg-pass')
  console.log(`${leaked ? 'LEAK ' : 'ok   '} [${kind}] ${JSON.stringify(text)}\n      -> ${JSON.stringify(out)}`)
}
