export interface DbStore {
  load(): Uint8Array | null;
  save(bytes: Uint8Array): boolean;
  clear(): void;
  available(): boolean;
}

const CHUNK = 0x8000;

function encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(binary);
}

function decode(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function defaultStorage(): Storage | null {
  return globalThis.localStorage ?? null;
}

export function createDbStore(
  key: string,
  getStorage: () => Storage | null = defaultStorage,
): DbStore {
  const storage = (): Storage | null => {
    try {
      return getStorage();
    } catch {
      return null;
    }
  };
  return {
    load() {
      try {
        const text = storage()?.getItem(key);
        return typeof text === "string" ? decode(text) : null;
      } catch {
        return null;
      }
    },
    save(bytes) {
      try {
        const target = storage();
        if (!target) {
          return false;
        }
        target.setItem(key, encode(bytes));
        return true;
      } catch {
        return false;
      }
    },
    clear() {
      try {
        storage()?.removeItem(key);
      } catch {
        return;
      }
    },
    available() {
      try {
        const target = storage();
        if (!target) {
          return false;
        }
        const probe = `${key}:probe`;
        target.setItem(probe, "1");
        target.removeItem(probe);
        return true;
      } catch {
        return false;
      }
    },
  };
}
