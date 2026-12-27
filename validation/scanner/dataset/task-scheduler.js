export function readTaskPriority(task) {
  return task.priority;
}

export function scheduleQueue(queue) {
  queue.priority({ level: 1 });
}

function customVideoEncoder() {
  return { priority() {} };
}

export function encodeVideo() {
  const stream = customVideoEncoder();
  stream.priority({ qos: 'high' });
}
