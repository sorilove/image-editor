import { Store } from './store.js';
process.umask(0o077);
const store = new Store();
const [command, value] = process.argv.slice(process.argv[2] === '--dev' ? 3 : 2);
if (command === 'list') console.table(store.tokens());
else if (command === 'revoke') {
  if (!value || !store.revoke(value)) process.exitCode = 1;
} else console.log(store.issue((command || 'local').slice(0, 50)).token);
store.db.close();
