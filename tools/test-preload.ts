/**
 * Bun test preload: fail closed if a git repository-location variable leaks into
 * the test process. Tests that create temporary repos would otherwise operate on
 * the real checkout.
 */
const UNSAFE = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

const leaked = UNSAFE.filter((name) => process.env[name] !== undefined);
if (leaked.length > 0) {
  console.error(`TEST PRELOAD: refusing to run with ${leaked.join(", ")} set`);
  process.exit(2);
}

// Unit tests assert the Russian source copy; i18n tests switch language explicitly.
import { setLanguagePref } from "../src/i18n";
setLanguagePref("ru");
