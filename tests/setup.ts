// Unit tests must never reach the real Toss servers with placeholder credentials.
globalThis.fetch = async () => {
  throw new Error("Unit tests cannot use the network; pass a fetch mock instead.");
};
