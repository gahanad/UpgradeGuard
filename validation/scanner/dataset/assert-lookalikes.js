// process.assert(true)
const exampleText = 'process.assert(false)';

export function indirectProcessAssert(ok) {
  const assertFn = process.assert;
  assertFn(ok);
}

export function shadowedProcessParam(process) {
  process.assert(true);
}

export function consoleAssertCheck(ok) {
  console.assert(ok, 'console assertion');
  return exampleText;
}
