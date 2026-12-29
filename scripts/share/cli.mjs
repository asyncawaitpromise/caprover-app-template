// Entry point for pnpm share, share:init, share:status, unshare and tunnel.

import { init } from './init.mjs';
import { LINK, OPEN, PROTECTED } from './lib/modes.mjs';
import * as session from './session.mjs';

const USAGE = `usage:
  pnpm share:init                   set up Cloudflare from the token in .env.local (safe to repeat)
  pnpm share [--for 2h]             share behind a login (default)
  pnpm share --link [--for 30m]     share with an expiring magic link, no login
  pnpm share --open [--for 5m]      share with no protection
  pnpm unshare                      stop, and go back to protected
  pnpm share:status
  pnpm tunnel protect on|off|link [--for 15m]
  pnpm tunnel link [--for 15m]      another magic link
  pnpm tunnel who | allow <email> | revoke <email>`;

function parse(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') continue;
    else if (argv[i] === '--for') {
      if (!argv[i + 1]) throw new Error('--for needs a duration, e.g. --for 30m');
      flags.lifetime = argv[++i];
    } else if (argv[i] === '--link' || argv[i] === '--open') flags[argv[i].slice(2)] = true;
    // A mistyped flag must not fall through to a different mode than the one meant
    else if (argv[i].startsWith('-')) throw new Error(`unknown option ${argv[i]}\n${USAGE}`);
    else positionals.push(argv[i]);
  }
  return { positionals, flags };
}

const commands = {
  init,
  share: (_, { link, open, lifetime }) => {
    if (link && open) throw new Error('choose --link or --open, not both');
    return session.share({ mode: link ? LINK : open ? OPEN : PROTECTED, lifetime });
  },
  unshare: session.unshare,
  status: session.status,
  monitor: ([hostname, id]) => session.monitor(hostname, id),
  tunnel: ([action, argument], { lifetime }) => {
    if (action === 'protect') return session.protect(argument, lifetime);
    if (action === 'link') return session.link(lifetime);
    if (action === 'who') return session.who();
    if (action === 'allow' || action === 'revoke') return session.changeAllowed(action, argument);
    throw new Error(USAGE);
  },
};

try {
  const [command, ...rest] = process.argv.slice(2);
  if (!commands[command]) throw new Error(USAGE);
  const { positionals, flags } = parse(rest);
  // `share` takes no words: `pnpm share open` must not silently share protected
  if (command === 'share' && positionals.length) throw new Error(`unexpected "${positionals[0]}"\n${USAGE}`);
  await commands[command](positionals, flags);
} catch (error) {
  console.error(`share: ${error.message}`);
  process.exitCode = 1;
}
