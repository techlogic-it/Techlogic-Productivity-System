import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import portalApi from '../portalApi';
// F8: one source for the guide: docs/it-deployment-guide.md, shown here with
// this company's server address and enrolment key filled in.
import guide from '../../../../docs/it-deployment-guide.md?raw';

// Small Markdown renderer for the guide's subset: headings, paragraphs,
// lists, tables, fenced code, inline code, bold, links.
function inline(text, key) {
  const parts = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0; let m; let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith('`')) parts.push(<code key={`${key}-${i++}`} className="rounded bg-gray-100 px-1 py-0.5 text-[0.85em] font-mono break-all">{t.slice(1, -1)}</code>);
    else if (t.startsWith('**')) parts.push(<strong key={`${key}-${i++}`}>{t.slice(2, -2)}</strong>);
    else { const [, label, href] = t.match(/\[([^\]]+)\]\(([^)]+)\)/); parts.push(<a key={`${key}-${i++}`} href={href} className="text-teal-700 hover:underline">{label}</a>); }
    last = m.index + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function renderGuide(md) {
  const lines = md.replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0; let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('```')) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
      i++;
      out.push(<pre key={k++} className="my-3 overflow-x-auto rounded-lg bg-gray-900 p-3 text-xs text-gray-100"><code>{code.join('\n')}</code></pre>);
      continue;
    }
    const h = line.match(/^(#{1,3}) (.*)/);
    if (h) {
      const cls = ['text-2xl font-bold mt-2 mb-3', 'text-lg font-semibold mt-6 mb-2 border-b border-gray-200 pb-1', 'text-base font-semibold mt-4 mb-1'][h[1].length - 1];
      out.push(<div key={k++} className={`${cls} text-gray-800`}>{inline(h[2], k)}</div>);
      i++; continue;
    }
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++]);
      const cells = (r) => r.slice(1, -1).split('|').map((c) => c.trim());
      const [head, , ...body] = rows;
      out.push(
        <div key={k++} className="my-3 overflow-x-auto"><table className="min-w-full text-sm border border-gray-200">
          <thead className="bg-gray-50"><tr>{cells(head).map((c, j) => <th key={j} className="px-3 py-1.5 text-left font-medium text-gray-700">{inline(c, `h${j}`)}</th>)}</tr></thead>
          <tbody className="divide-y divide-gray-100">{body.map((r, ri) => <tr key={ri}>{cells(r).map((c, j) => <td key={j} className="px-3 py-1.5 align-top text-gray-700">{inline(c, `c${ri}${j}`)}</td>)}</tr>)}</tbody>
        </table></div>,
      );
      continue;
    }
    const li = line.match(/^(\s*)(- |\d+\. )(.*)/);
    if (li) {
      const ordered = /\d/.test(li[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^(\s*)(- |\d+\. )(.*)/);
        if (!m) break;
        items.push({ nested: m[1].length > 0, text: m[3] });
        i++;
      }
      const Tag = ordered ? 'ol' : 'ul';
      out.push(<Tag key={k++} className={`my-2 space-y-1 pl-6 text-sm text-gray-700 ${ordered ? 'list-decimal' : 'list-disc'}`}>{items.map((it, j) => <li key={j} className={it.nested ? 'ml-5 list-[circle]' : ''}>{inline(it.text, `l${j}`)}</li>)}</Tag>);
      continue;
    }
    if (line.trim() === '') { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() !== '' && !/^(#|\||```|\s*- |\d+\. )/.test(lines[i])) para.push(lines[i++]);
    out.push(<p key={k++} className="my-2 text-sm text-gray-700 leading-relaxed">{inline(para.join(' '), k)}</p>);
  }
  return out;
}

export default function PortalItGuide() {
  const [params] = useSearchParams();
  const orgId = params.get('org');
  const [key, setKey] = useState(null);
  useEffect(() => {
    if (!orgId) return;
    portalApi.get(`/orgs/organisations/${orgId}/enrollment-key`).then((r) => setKey(r.data?.enrollmentKey || null)).catch(() => setKey(null));
  }, [orgId]);
  const filled = guide
    .replaceAll('<SERVER_URL>', window.location.origin)
    .replaceAll('<ENROLMENT_KEY>', key || '<ENROLMENT_KEY>');
  return (
    <div className="max-w-3xl print:max-w-none">
      <div className="mb-2 flex items-center justify-between gap-2 print:hidden">
        <Link to="/portal/admin" className="text-sm text-teal-700 hover:underline">← Admin</Link>
        <button onClick={() => window.print()} className="rounded-lg border border-gray-300 px-3 py-1 text-sm text-gray-700 hover:bg-gray-50">Print / save as PDF</button>
      </div>
      {!key && <p className="mb-3 rounded-lg bg-amber-50 border border-amber-200 p-2 text-xs text-amber-800 print:hidden">Open this guide from Admin &gt; Company enrolment key to see your company's key filled in.</p>}
      <div className="rounded-xl border border-gray-200 bg-white p-6">{renderGuide(filled)}</div>
    </div>
  );
}
