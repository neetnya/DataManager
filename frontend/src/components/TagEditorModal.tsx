import { Fragment } from "preact";
import type { JSX } from "preact";
import type { ColumnMeta, TableViewData, Tag } from "../lib/types";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Trash2, X } from "lucide-preact";
import { errorMessage, splitGroupValues } from "../lib/api";
import { useModalStack } from "../lib/modalStack";

const ALL_GROUP_SCOPE = "__ALL__";

export interface TagEditorTarget {
  column: ColumnMeta;
  rowId?: number;
  rowIds?: number[];
  rowDisplayIndex?: number;
  cellValue?: string;
  cellValues?: string[];
}

export interface TagEditorModalProps {
  target: TagEditorTarget;
  view: TableViewData;
  groupSeparator: string;
  onAddRowTags: (rowIds: number[], tagName: string) => Promise<void>;
  onRemoveRowTags: (rowIds: number[], tagId: number) => Promise<void>;
  onAddGroupTags: (columnId: number, groupValues: string[], tagName: string) => Promise<void>;
  onRemoveGroupTags: (columnId: number, groupValues: string[], tagId: number) => Promise<void>;
  onDeleteTag: (tag: Tag) => Promise<void>;
  onClose: () => void;
}

export function TagEditorModal({
  target,
  view,
  groupSeparator,
  onAddRowTags,
  onRemoveRowTags,
  onAddGroupTags,
  onRemoveGroupTags,
  onDeleteTag,
  onClose,
}: TagEditorModalProps) {
  const isGroup = target.column.is_group;
  const rowIds = useMemo(() => {
    if (Array.isArray(target.rowIds) && target.rowIds.length > 0) return target.rowIds;
    return target.rowId !== undefined ? [target.rowId] : [];
  }, [target.rowId, target.rowIds]);
  const isBatchRows = rowIds.length > 1;

  const groupValues = useMemo(() => {
    if (!isGroup) return [];
    const sources = Array.isArray(target.cellValues)
      ? target.cellValues
      : [target.cellValue ?? ""];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of sources) {
      for (const part of splitGroupValues(raw, groupSeparator)) {
        if (!seen.has(part)) {
          seen.add(part);
          out.push(part);
        }
      }
    }
    return out;
  }, [groupSeparator, isGroup, target.cellValue, target.cellValues]);

  const [selectedScope, setSelectedScope] = useState(() =>
    groupValues.length > 1 ? ALL_GROUP_SCOPE : (groupValues[0] ?? ""),
  );
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isGroup) return;
    if (groupValues.length === 0) {
      setSelectedScope("");
    } else if (groupValues.length === 1) {
      setSelectedScope(groupValues[0]);
    } else if (selectedScope !== ALL_GROUP_SCOPE && !groupValues.includes(selectedScope)) {
      setSelectedScope(ALL_GROUP_SCOPE);
    }
  }, [groupValues, isGroup, selectedScope]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useModalStack({ close: onClose });

  const activeGroupValues = useMemo(() => {
    if (!isGroup) return [];
    if (selectedScope === ALL_GROUP_SCOPE) return groupValues;
    return selectedScope ? [selectedScope] : [];
  }, [groupValues, isGroup, selectedScope]);

  // 统计每个标签在目标对象集合上的命中次数：全部命中 -> attachedIds；部分命中 -> partialIds
  const { attachedIds, partialIds } = useMemo(() => {
    const full = new Set<number>();
    const partial = new Set<number>();
    if (isGroup) {
      const targetCount = activeGroupValues.length;
      if (targetCount === 0) return { attachedIds: full, partialIds: partial };
      const targetSet = new Set(activeGroupValues);
      const counts = new Map<number, number>();
      for (const link of view.group_tags) {
        if (link.column_id === target.column.id && targetSet.has(link.group_value)) {
          counts.set(link.tag_id, (counts.get(link.tag_id) ?? 0) + 1);
        }
      }
      for (const [tagId, count] of counts.entries()) {
        if (count >= targetCount) full.add(tagId);
        else if (count > 0) partial.add(tagId);
      }
    } else {
      const targetCount = rowIds.length;
      if (targetCount === 0) return { attachedIds: full, partialIds: partial };
      const targetSet = new Set(rowIds);
      const counts = new Map<number, number>();
      for (const link of view.row_tags) {
        if (targetSet.has(link.row_id)) {
          counts.set(link.tag_id, (counts.get(link.tag_id) ?? 0) + 1);
        }
      }
      for (const [tagId, count] of counts.entries()) {
        if (count >= targetCount) full.add(tagId);
        else if (count > 0) partial.add(tagId);
      }
    }
    return { attachedIds: full, partialIds: partial };
  }, [
    activeGroupValues,
    isGroup,
    rowIds,
    target.column.id,
    view.group_tags,
    view.row_tags,
  ]);

  const canAttach = isGroup ? activeGroupValues.length > 0 : rowIds.length > 0;

  const runAction = async (fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleCreateAndAttach = async (e: JSX.TargetedEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || !canAttach) return;
    await runAction(async () => {
      if (isGroup) {
        await onAddGroupTags(target.column.id, activeGroupValues, trimmed);
      } else {
        await onAddRowTags(rowIds, trimmed);
      }
      setNewName("");
    });
  };

  const title = isGroup
    ? groupValues.length === 1
      ? `分组标签 · ${groupValues[0]}`
      : `分组标签 · 共 ${groupValues.length} 个分组值${isBatchRows ? "（批量）" : ""}`
    : isBatchRows
      ? `行标签 · 已选 ${rowIds.length} 行（批量）`
      : `行标签 · 第 ${target.rowDisplayIndex} 行`;

  return (
    <div class="modal-backdrop" onMouseDown={onClose}>
      <div
        class="modal"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-header">
          <h3 class="modal-title">{title}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
        <div class="modal-body">
          {isGroup && groupValues.length === 0
            ? (<p class="dialog-message">所选分组单元格均为空。</p>)
            : (
                <Fragment>
                  {isGroup &&
                  groupValues.length > 1 &&
                  (
                    <div class="scope-tabs">
                      <button
                        key={ALL_GROUP_SCOPE}
                        type="button"
                        class={`scope-tab ${selectedScope === ALL_GROUP_SCOPE ? "active" : ""}`}
                        onClick={() => setSelectedScope(ALL_GROUP_SCOPE)}
                      >
                        全部 ({groupValues.length})
                      </button>
                      {groupValues.map(
                        (gv) => (
                          <button
                            key={gv}
                            type="button"
                            class={`scope-tab ${selectedScope === gv ? "active" : ""}`}
                            onClick={() => setSelectedScope(gv)}
                          >
                            {gv}
                          </button>
                        ),
                      )}
                    </div>
                  )}

                  <form class="tag-add-row" onSubmit={handleCreateAndAttach}>
                    <input
                      ref={inputRef}
                      class="input"
                      style={{ flex: 1 }}
                      value={newName}
                      placeholder="输入标签名"
                      onInput={(e) => setNewName(e.currentTarget.value)}
                    />
                    <button
                      type="submit"
                      class="btn btn-primary"
                      disabled={busy || !newName.trim()}
                    >
                      添加
                    </button>
                  </form>

                  {view.tags.length > 0 &&
                  (
                    <div class="tag-list">
                      {view.tags.map((tag) => {
                        const attached = attachedIds.has(tag.id);
                        const isPartial = !attached && partialIds.has(tag.id);
                        return (
                          <div key={tag.id} class="tag-list-row">
                            <span class="tag-list-name" title={tag.name}>
                              {tag.name}
                              {isPartial && (<span class="tag-partial-badge">部分</span>)}
                            </span>
                            <div class="tag-list-actions">
                              <button
                                type="button"
                                class={`btn btn-sm ${attached ? "" : "btn-primary"}`}
                                disabled={busy}
                                onClick={() =>
                                  void runAction(async () => {
                                    if (isGroup) {
                                      if (attached) {
                                        await onRemoveGroupTags(
                                          target.column.id,
                                          activeGroupValues,
                                          tag.id,
                                        );
                                      } else {
                                        await onAddGroupTags(
                                          target.column.id,
                                          activeGroupValues,
                                          tag.name,
                                        );
                                      }
                                    } else if (attached) {
                                      await onRemoveRowTags(rowIds, tag.id);
                                    } else {
                                      await onAddRowTags(rowIds, tag.name);
                                    }
                                  })}
                              >
                                {attached ? "移除" : "添加"}
                              </button>
                              <button
                                type="button"
                                class="btn btn-sm btn-danger-ghost btn-icon"
                                title="删除标签"
                                disabled={busy}
                                onClick={() => void runAction(() => onDeleteTag(tag))}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Fragment>
              )}
          {error && (<div class="form-error">{error}</div>)}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
