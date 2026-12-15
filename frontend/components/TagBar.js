import { html } from "../lib/html.js";

export function TagBar({ tags, activeTag, onToggleTag, onTagContextMenu }) {
  if (tags.length === 0) return null;

  return html`
    <div class="tag-bar">
      ${tags.map((tag) => {
        const isActive = activeTag === tag.name;
        const groupOnly = tag.has_group_links && !tag.has_row_links;
        return html`
          <button
            key=${tag.id}
            type="button"
            class=${`tag-pill ${isActive ? "active" : ""} ${groupOnly ? "is-group" : ""}`}
            onClick=${() => onToggleTag(tag.name)}
            onContextMenu=${(e) => {
              e.preventDefault();
              onTagContextMenu(e, tag);
            }}
          >
            ${(tag.has_row_links || tag.has_group_links) &&
            html`
              <span class="tag-dots" aria-hidden="true">
                ${tag.has_row_links && html`<span class="tag-dot row" />`}
                ${tag.has_group_links && html`<span class="tag-dot group" />`}
              </span>
            `}
            <span>${tag.name}</span>
            <span class="tag-count">(${tag.count})</span>
          </button>
        `;
      })}
    </div>
  `;
}
