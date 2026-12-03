import { useEffect, useRef, useState } from "react";
import type { CanvasNode } from "@step-workspace/contracts";
import { Modal } from "../../shared/Modal";

interface Props {
  parent: CanvasNode | null;
  pending: boolean;
  onCreate: (prompt: string) => void;
  onClose: () => void;
}

export function NewSessionModal({ parent, pending, onCreate, onClose }: Props) {
  const [prompt, setPrompt] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const text = prompt.trim();
  return (
    <Modal
      kicker={parent ? "CHILD SESSION" : "NEW SESSION"}
      title={parent ? "派生子会话" : "新建会话"}
      description={parent
        ? <>将自动携带「<b>{parent.title}</b>」的任务与结果摘要作为上下文。</>
        : "一个节点就是一个 StepCode Session，输入任务后立即开始执行。"}
      pending={pending}
      onSubmit={() => { if (text) onCreate(text); }}
      onClose={onClose}
      actions={<>
        <button className="btn ghost" type="button" onClick={onClose} disabled={pending}>取消</button>
        <button className="btn primary" type="submit" disabled={pending || !text}>{pending ? "正在创建…" : parent ? "创建子会话" : "创建并运行"}</button>
      </>}
    >
      <label htmlFor="session-prompt">任务</label>
      <textarea
        id="session-prompt"
        ref={ref}
        rows={7}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder={parent ? "例如：基于父会话的结论，继续检查边界条件" : "例如：检查这个项目的测试覆盖，找出最值得补的 3 个用例"}
      />
    </Modal>
  );
}
