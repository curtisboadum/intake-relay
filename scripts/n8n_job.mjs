export async function runLocally({ startInstance, startGateway, action }) {
  const instance = await startInstance();
  try {
    const gateway = await startGateway(instance);
    try {
      return await action(gateway);
    } finally {
      await gateway.close();
    }
  } finally {
    await instance.close();
  }
}
