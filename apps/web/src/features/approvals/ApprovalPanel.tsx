import { useState } from "react";
import type { HumanInputAnswerInput, HumanInputRequest } from "@step-workspace/contracts";
import { formatTime } from "../../shared/labels";

interface Props {
  requests: HumanInputRequest[];
  pending: boolean;
  onAnswer: (requestId: string, answer: HumanInputAnswerInput) => Promise<boolean>;
}

export function ApprovalPanel({ requests, pending, onAnswer }: Props) {
  if (requests.length === 0) return null;
  return (
    <section className="approval-stack" aria-label="待处理审批">
      {requests.map((request) => (
        <ApprovalCard key={request.id} request={request} pending={pending} onAnswer={onAnswer} />
      ))}
    </section>
  );
}

function ApprovalCard({ request, pending, onAnswer }: Pick<Props, "pending" | "onAnswer"> & { request: HumanInputRequest }) {
  const [text, setText] = useState(() => typeof request.metadata?.prefill === "string" ? request.metadata.prefill : "");
  const method = typeof request.metadata?.method === "string" ? request.metadata.method : "confirm";
  const answer = (value: HumanInputAnswerInput) => void onAnswer(request.id, value);

  return (
    <article className="approval-card" role="alert">
      <header>
        <div>
          <span className="approval-kicker">StepCode 需要确认</span>
          <h3>{request.question}</h3>
        </div>
        {request.deadlineAt && <time title="超时将自动拒绝">{formatTime(request.deadlineAt)} 前</time>}
      </header>
      <pre className="approval-context">{request.context}</pre>

      {method === "confirm" && (
        <div className="approval-actions">
          <button className="btn primary small" disabled={pending} onClick={() => answer({ confirmed: true })}>允许一次</button>
          <button className="btn danger small" disabled={pending} onClick={() => answer({ confirmed: false })}>拒绝</button>
        </div>
      )}

      {method === "select" && (
        <div className="approval-options">
          {request.options.map((option) => (
            <button key={option.id} className="btn small" disabled={pending} title={option.description || undefined} onClick={() => answer({ optionId: option.id })}>
              {option.title}
            </button>
          ))}
        </div>
      )}

      {(method === "input" || method === "editor") && (
        <form
          className="approval-input"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) answer({ text });
          }}
        >
          {method === "editor" ? (
            <textarea
              rows={5}
              value={text}
              disabled={pending}
              placeholder={typeof request.metadata?.placeholder === "string" ? request.metadata.placeholder : undefined}
              onChange={(event) => setText(event.target.value)}
              aria-label="审批输入"
            />
          ) : (
            <input
              value={text}
              disabled={pending}
              placeholder={typeof request.metadata?.placeholder === "string" ? request.metadata.placeholder : undefined}
              onChange={(event) => setText(event.target.value)}
              aria-label="审批输入"
            />
          )}
          <button className="btn primary small" type="submit" disabled={pending || !text.trim()}>提交</button>
        </form>
      )}

      <footer>
        <span>{request.impact}</span>
        <button className="btn ghost small" disabled={pending} onClick={() => answer({ cancelled: true })}>取消 / 拒绝</button>
      </footer>
    </article>
  );
}
