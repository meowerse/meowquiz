import { performance } from "node:perf_hooks";
import { defaultBase, resolveAppearance } from "../src/core/palette";
import { createDemoQuiz, cloneQuiz, serializeQuizText } from "../src/core/quiz";
import { exportBackup, restoreBackup } from "../src/services/backup";
import { QuizLibrary } from "../src/services/library";
import { MemoryStorage } from "../src/services/memory";
import { migrateLegacyData } from "../src/services/legacy";
import { loadStorageStats } from "../src/services/stats";

let started = performance.now();

async function main(): Promise<void> {
  const storage = new MemoryStorage();
  for (let index = 0; index < 200; index += 1) {
    const quiz = cloneQuiz(createDemoQuiz());
    quiz.title = `Набор ${index}`;
    storage.files.set(
      `quizzes/${quiz.title}.json`,
      new TextEncoder().encode(serializeQuizText(quiz)),
    );
  }
  const library = new QuizLibrary(storage);

  started = performance.now();
  await library.list();
  console.log(`list 200 quizzes: ${(performance.now() - started).toFixed(1)} ms`);

  started = performance.now();
  for (let index = 0; index < 10_000; index += 1) {
    resolveAppearance(
      {
        themeMode: index % 2 === 0 ? "dark" : "light",
        backgroundColor: "",
        accentColor: "",
        focusColor: "",
        panelOpacity: 0.96,
      },
      defaultBase(index % 2 === 0 ? "dark" : "light"),
    );
  }
  console.log(`10k palette resolutions: ${(performance.now() - started).toFixed(1)} ms`);

  const legacy = new MemoryStorage();
  for (let index = 0; index < 50; index += 1) {
    legacy.files.set(
      `legacy-${index}.json`,
      new TextEncoder().encode(
        JSON.stringify(["1.0.0", ["Тема", { type: 0, text: "Вопрос", answer: "Ответ" }]]),
      ),
    );
  }
  started = performance.now();
  const report = await migrateLegacyData(legacy);
  console.log(
    `migrate 50 flat quizzes: ${(performance.now() - started).toFixed(1)} ms (${report.imported.length})`,
  );

  const mediaStorage = new MemoryStorage();
  await mediaStorage.writeTextAtomic("quizzes/Демо.json", serializeQuizText(createDemoQuiz()));
  for (let index = 0; index < 20; index += 1) {
    await mediaStorage.writeBytesAtomic(
      `media/Демо/image-${index}.webp`,
      new Uint8Array(256 * 1024),
    );
  }
  started = performance.now();
  const backup = await exportBackup(mediaStorage);
  console.log(`backup 5 MB export: ${(performance.now() - started).toFixed(1)} ms`);
  const target = new MemoryStorage();
  started = performance.now();
  await restoreBackup(target, backup.bytes);
  console.log(`backup 5 MB restore: ${(performance.now() - started).toFixed(1)} ms`);

  started = performance.now();
  const stats = await loadStorageStats(target);
  console.log(
    `stats: ${(performance.now() - started).toFixed(1)} ms (${stats.totalFiles} files, ${stats.totalBytes} bytes)`,
  );
}

await main();
