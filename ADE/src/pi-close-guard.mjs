// Read the current host at the instant of the request: /new can replace it.
export function activePiWork(session, {running, pendingCommand, team, triad, routing} = {}) {
 if (routing) return '프로젝트를 연결하는 중입니다.';
 if (session?.isCompacting) return '대화를 요약하는 중입니다.';
 if (session?.isRetrying) return '모델 응답을 다시 기다리는 중입니다.';
 if (triad) return '협의에 참여한 모델의 의견을 기다리는 중입니다.';
 if (team) return '위임한 작업의 결과를 기다리는 중입니다.';
 if (session?.isBashRunning) return '터미널 명령이 실행 중입니다.';
 if (running || pendingCommand || session?.isStreaming || session?.isIdle === false) return '에이전트가 작업 중입니다.';
 if (session?.pendingMessageCount) return '아직 처리하지 않은 지시가 있습니다.';
 return '';
}

export const keepPi = '작업 계속하기', stopPi = '작업을 중단하고 종료';
export const closeWarning = reason => reason + ' 지금 Pi를 종료하면 작업이 중단될 수 있습니다.';

export const withCloseGuard = Base => class extends Base {
 showSessionSelector() {
  if (typeof this.openResumeSelector === 'function') return this.openResumeSelector(this);
  return super.showSessionSelector();
 }
 async shutdown(options) {
  if (this.isShuttingDown) return;
  if (options?.fromSignal || options?.confirmed) return super.shutdown(options);
  if (this.closePromptOpen) return;
  const reason = this.getCloseReason?.();
  if (reason) {
   this.closePromptOpen = true;
   try {
    const choice = await this.showExtensionSelector(closeWarning(reason), [keepPi, stopPi]);
    if (choice !== stopPi) { this.shutdownRequested = false; return; }
   } catch { this.shutdownRequested = false; return; }
   finally { this.closePromptOpen = false; }
  }
  return super.shutdown(options);
 }
};
