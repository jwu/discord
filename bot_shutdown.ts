export async function exitAfterCleanup(cleanup: () => Promise<void>, timeoutMs = 10_000): Promise<never> {
  const deadline = setTimeout(() => {
    console.error("Bot 关闭超时，强制退出");
    process.exit(process.exitCode || 1);
  }, timeoutMs);
  try {
    await cleanup();
  } catch (error) {
    console.error(`Bot 关闭失败 (${String(error)})`);
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
  process.exit(process.exitCode ?? 0);
}
