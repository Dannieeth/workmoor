(() => {
  const finish = () => {
    globalThis.__t6PreviewComposition?.resolve();
    delete globalThis.__t6PreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__t6PreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
