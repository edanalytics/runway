import { upperFirst } from 'lodash';

// Names of the executor's ECS resources, which are defined per size in
// cloudformation/templates/ecs.yml. Keep these in sync with that template.

const EXECUTOR_TASK_SIZES = ['small', 'medium', 'large'] as const;
type ExecutorTaskSize = (typeof EXECUTOR_TASK_SIZES)[number];

export const isExecutorTaskSize = (size: string | null): size is ExecutorTaskSize =>
  EXECUTOR_TASK_SIZES.includes(size as ExecutorTaskSize);

export const executorContainerName = (envLabel: string, size: ExecutorTaskSize) =>
  `${envLabel}-JobExecutor${upperFirst(size)}`;

export const executorLogGroupName = (envLabel: string, size: ExecutorTaskSize) =>
  `/ecs/JobExecutor${upperFirst(size)}-${envLabel}`;

// The awslogs driver names each stream {awslogs-stream-prefix}/{container}/{task id}.
export const executorLogStreamName = (
  envLabel: string,
  size: ExecutorTaskSize,
  ecsTaskArn: string
) => {
  const taskId = ecsTaskArn.split('/').pop();
  return `ecs/${executorContainerName(envLabel, size)}/${taskId}`;
};
