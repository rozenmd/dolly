const EVAL_COMMAND = 'dolly_command=$DOLLY_COMMAND; unset DOLLY_COMMAND; eval "$dolly_command"';

export const EXEC_SCRIPT = `[ -n "\${BASH_VERSION-}" ] || exec bash -c '${EVAL_COMMAND}'; ${EVAL_COMMAND}`;
