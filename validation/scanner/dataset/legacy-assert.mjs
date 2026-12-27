import proc from 'node:process';

export function verifyState(ok) {
  proc.assert(ok);
}
