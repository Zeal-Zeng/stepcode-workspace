import { useEffect, useRef, useState } from "react";
import type { AutonomyLevel, CreateWorkspaceInput } from "@step-workspace/contracts";
import { Modal } from "../../shared/Modal";

interface Props {
  pending: boolean;
  onCreate: (input: CreateWorkspaceInput) => void;
  onClose: () => void;
}

const autonomyOptions: Array<{ value: AutonomyLevel; label: string }> = [
  { value: "conservative", label: "Conservative · 高风险操作逐项确认" },
  { value: "balanced", label: "Balanced · 平衡执行与确认" },
  { value: "autonomous", label: "Autonomous · 自主执行低风险操作" },
];

export function CreateWorkspaceModal({ pending, onCreate, onClose }: Props) {
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [autonomy, setAutonomy] = useState<AutonomyLevel>("balanced");
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => { nameRef.current?.focus(); }, []);
  const ready = name.trim() !== "" && rootPath.trim() !== "";
  return (
    <Modal
      kicker="NEW WORKSPACE"
      title="创建 Workspace"
      description="Workspace 绑定一个项目目录，其中的会话都在该目录下运行。"
      pending={pending}
      onSubmit={() => { if (ready) onCreate({ name: name.trim(), rootPath: rootPath.trim(), autonomyLevel: autonomy }); }}
      onClose={onClose}
      actions={<>
        <button className="btn ghost" type="button" onClick={onClose} disabled={pending}>取消</button>
        <button className="btn primary" type="submit" disabled={pending || !ready}>{pending ? "正在创建…" : "创建 Workspace"}</button>
      </>}
    >
      <label htmlFor="workspace-name">名称</label>
      <input ref={nameRef} id="workspace-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Order Warehouse" />
      <label htmlFor="workspace-root">项目根目录 <span>绝对路径，支持 ~</span></label>
      <input id="workspace-root" value={rootPath} onChange={(event) => setRootPath(event.target.value)} placeholder="/Users/you/project" />
      <label htmlFor="workspace-autonomy">自治级别</label>
      <select
        id="workspace-autonomy"
        value={autonomy}
        onChange={(event) => setAutonomy(autonomyOptions.find((option) => option.value === event.target.value)?.value ?? "balanced")}
      >
        {autonomyOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </Modal>
  );
}
