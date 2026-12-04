// @ts-check
// The response format is a caller preference. Exact retries of the same
// verdict must keep the original command identity and durable result.
export async function submitHostReview(service, {view, ...submission}, key) {
  const task = await service.submit(submission, key);
  if (view !== 'receipt') return task;
  return {
    id: task.id,
    goalId: task.goalId,
    ticketId: submission.ticketId,
    decision: submission.verdict.decision,
    statusAtSubmission: task.status,
  };
}
