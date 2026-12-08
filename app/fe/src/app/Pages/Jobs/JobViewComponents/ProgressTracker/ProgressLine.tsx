import { Box, Progress, usePrefersReducedMotion } from '@chakra-ui/react';
import { ProgressStepStatus } from './JobProgressTracker';

// The line is decorative: each step's hidden text carries its status. It's an li because the
// tracker is an ol, and aria-hidden keeps it out of the list.
export const ProgressLine = ({
  prevStepStatus,
  nextStepStatus,
}: {
  prevStepStatus: ProgressStepStatus;
  nextStepStatus: ProgressStepStatus;
}) => {
  const prefersReducedMotion = usePrefersReducedMotion({ ssr: false });
  const isInProgress = prevStepStatus === 'done' && nextStepStatus === 'in progress';
  if (isInProgress && !prefersReducedMotion) {
    return (
      <Box as="li" aria-hidden="true" flexGrow={1}>
        <Progress colorScheme="progressGreen" bg="transparent" size="xs" isIndeterminate />
      </Box>
    );
  }

  // Under reduced motion the in-progress line is a static bar, still distinct from done and not started.
  const isDone = nextStepStatus === 'done' || nextStepStatus === 'error';
  return (
    <Box
      as="li"
      aria-hidden="true"
      borderWidth="0px"
      flexGrow={1}
      height=".25rem"
      borderRadius="4px"
      bg={isInProgress || isDone ? 'green.100' : 'blue.50'}
      opacity={isInProgress ? '60%' : !isDone ? '40%' : undefined}
    ></Box>
  );
};
