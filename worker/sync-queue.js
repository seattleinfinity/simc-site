export async function enqueueMailingListSync(env) {
  try {
    await env.MAILING_LIST_SYNC.send({ type: 'sync' });
  } catch {
    console.error('Mailing-list sync enqueue failed');
  }
}
