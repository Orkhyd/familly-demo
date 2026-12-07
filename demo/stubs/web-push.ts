const webpush = {
  generateVAPIDKeys: () => ({ publicKey: "", privateKey: "" }),
  sendNotification: async (..._args: unknown[]): Promise<never> => {
    throw new Error("Web push is unavailable in the demo");
  },
};

export default webpush;
