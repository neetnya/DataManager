import type { JSX } from "preact";
import type { TagSummary } from "../lib/types";

export interface TagBarProps {
  tags: TagSummary[];
  activeTag: string | null;
  onToggleTag: (name: string) => void;
  onTagContextMenu: (e: JSX.TargetedMouseEvent<HTMLButtonElement>, tag: TagSummary) => void;
}

export function TagBar({ tags, activeTag, onToggleTag, onTagContextMenu }: TagBarProps) {
  if (tags.length === 0) return null;

  return (
    <div class="tag-bar">
      {tags.map((tag) => {
        const isActive = activeTag === tag.name;
        const groupOnly = tag.has_group_links && !tag.has_row_links;
        return (
          <button
            key={tag.id}
            type="button"
            class={`tag-pill ${isActive ? "active" : ""} ${groupOnly ? "is-group" : ""}`}
            onClick={() => onToggleTag(tag.name)}
            onContextMenu={(e) => {
              e.preventDefault();
              onTagContextMenu(e, tag);
            }}
          >
            {(tag.has_row_links || tag.has_group_links) &&
            (
              <span class="tag-dots" aria-hidden="true">
                {tag.has_row_links && (<span class="tag-dot row" />)}
                {tag.has_group_links && (<span class="tag-dot group" />)}
              </span>
            )}
            <span>{tag.name}</span>
            <span class="tag-count">({tag.count})</span>
          </button>
        );
      })}
    </div>
  );
}
