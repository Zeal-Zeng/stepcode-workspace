import { useEffect, useRef, useState } from "react";
import type { CanvasNode, HarnessId, HarnessInfo, ModelInfo, ModelRef } from "@step-workspace/contracts";
import { Modal } from "../../shared/Modal";
import { groupModelsByProvider } from "../../shared/models";
import { harnessLabels, isActive } from "../../shared/labels";

interface Props {
  parent: CanvasNode | null;
  pending: boolean;
  loadModels: () => Promise<ModelInfo[]>;
  harnesses: HarnessInfo[];
  onCreate: (prompt: string, model?: ModelRef, harness?: HarnessId) => void;
  onClose: () => void;
}

export function NewSessionModal({ parent, pending, loadModels, harnesses, onCreate, onClose }: Props) {
  const [prompt, setPrompt] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelKey, setModelKey] = useState("");
  const [harness, setHarness] = useState<HarnessId>(parent?.harness ?? "stepcode");
  const [modelsError, setModelsError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  useEffect(() => {
    let active = true;
    loadModels().then((result) => {
      if (active) setModels(result);
    }).catch(() => {
      if (active) setModelsError("无法读取模型列表，将使用引擎默认模型。");
    });
    return () => { active = false; };
  }, [loadModels]);
  useEffect(() => {
    setHarness((current) => {
      if (harnesses.some((item) => item.id === current)) return current;
      if (parent?.harness && harnesses.some((item) => item.id === parent.harness)) return parent.harness;
      return harnesses[0]?.id ?? current;
    });
  }, [harnesses, parent?.harness]);

  const text = prompt.trim();
  const [provider, modelId] = modelKey.split("/");
  const inheritedModel = parent?.harness === harness && parent.modelProvider && parent.modelId
    ? { provider: parent.modelProvider, modelId: parent.modelId }
    : undefined;
  const submit = () => {
    if (!text) return;
    const selectedModel = harness === "opencode"
      ? inheritedModel
      : provider && modelId ? { provider, modelId } : undefined;
    onCreate(text, selectedModel, harness);
  };
  const inheritedModelLabel = inheritedModel ? `${inheritedModel.provider}/${inheritedModel.modelId}` : null;

  return (
    <Modal
      kicker={parent ? "CHILD SESSION" : "NEW SESSION"}
      title={parent ? "派生子会话" : "新建会话"}
      description={parent
        ? isActive(parent.status)
          ? <>将携带「<b>{parent.title}</b>」的任务与当前进展快照作为上下文。</>
          : <>将自动携带「<b>{parent.title}</b>」的任务与结果摘要作为上下文。</>
        : "选择执行引擎并输入任务，创建后立即开始执行。"}
      pending={pending}
      onSubmit={submit}
      onClose={onClose}
      actions={<>
        <button className="btn ghost" type="button" onClick={onClose} disabled={pending}>取消</button>
        <button className="btn primary" type="submit" disabled={pending || !text}>{pending ? "正在创建…" : parent ? "创建子会话" : "创建并运行"}</button>
      </>}
    >
      <label htmlFor="session-harness">执行引擎</label>
      <select
        id="session-harness"
        value={harness}
        disabled={pending}
        onChange={(event) => {
          setHarness(event.target.value as HarnessId);
          setModelKey("");
        }}
      >
        {(harnesses.length > 0 ? harnesses : [{ id: harness, name: harnessLabels[harness] }]).map((item) => (
          <option key={item.id} value={item.id}>{harnessLabels[item.id] ?? item.name}</option>
        ))}
      </select>
      <label htmlFor="session-prompt">任务</label>
      <textarea
        id="session-prompt"
        ref={ref}
        rows={7}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder={parent ? "例如：基于父会话的结论，继续检查边界条件" : "例如：检查这个项目的测试覆盖，找出最值得补的 3 个用例"}
      />
      {harness === "stepcode" ? (
        <>
          <label htmlFor="session-model">模型</label>
          <select
            id="session-model"
            value={modelKey}
            disabled={pending}
            onChange={(event) => setModelKey(event.target.value)}
          >
            <option value="">
              {inheritedModelLabel ? `默认（继承父会话 ${inheritedModelLabel}）` : "默认模型（引擎默认）"}
            </option>
            {groupModelsByProvider(models).map(([provider, providerModels]) => (
              <optgroup key={provider} label={provider}>
                {providerModels.map((model) => (
                  <option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
                    {model.id}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {modelsError && <p className="field-hint">{modelsError}</p>}
        </>
      ) : (
        <p className="field-hint">
          {inheritedModelLabel ? `继承父会话模型 ${inheritedModelLabel}。` : "使用 OpenCode 默认模型。"} 创建后可在会话详情中切换模型。
        </p>
      )}
    </Modal>
  );
}
