/**
 * PASS-2b, rule 7 (after the PASS-2a rehearsal incident): a test run never
 * reads backend/.env and never reaches a real gateway or mail service.
 *
 * A test run is NODE_ENV=test, or any process Node's own test runner started
 * (it sets NODE_TEST_CONTEXT in every test file's process). Written new.
 */
export function isTestRun(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT);
}

/**
 * ConfigModule's options. Nest's ConfigModule fills every variable that is
 * NOT already set from the .env file in the working folder, so a variable a
 * harness "unsets" would be filled with the real key. In a test run, or with
 * QRPARK_IGNORE_ENV_FILE=1 (the rehearsal harness), no .env file is read at all.
 */
export function envFileOptions(env: NodeJS.ProcessEnv): { isGlobal: true; ignoreEnvFile: boolean } {
  return { isGlobal: true, ignoreEnvFile: isTestRun(env) || env.QRPARK_IGNORE_ENV_FILE === '1' };
}
