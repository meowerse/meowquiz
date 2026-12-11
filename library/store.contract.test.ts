import { rawErasure } from "./erasure";
import { LibraryStore } from "./store-d1";
import { storeContract } from "./store.contract";
import { newTestDb } from "./test-d1";

storeContract("D1 (bun:sqlite double)", () => new LibraryStore(newTestDb().d1, rawErasure));
