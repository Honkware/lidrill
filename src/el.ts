import { h, type VNode, type VNodeChildren, type VNodeData } from 'snabbdom'

// Snabbdom splits selector strings on '.' and '#', which breaks Tailwind
// classes containing dots (p-3.5, py-1.5, tracking-[-0.025em]). Passing tokens
// through data.class applies them via classList verbatim while merging any
// dynamic class flags from the caller.
export function el(tag: string, classes?: string | VNodeData | VNodeChildren, data?: VNodeData | VNodeChildren, children?: VNodeChildren): VNode {
  if (typeof classes !== 'string') return el(tag, '', classes, data as VNodeChildren)
  const tokens = classes.trim() ? classes.trim().split(/\s+/) : []
  const isData = typeof data === 'object' && data !== null && !Array.isArray(data) && !('sel' in data)
  const vdata: VNodeData = isData ? { ...(data as VNodeData) } : {}
  const kids: VNodeChildren | undefined = children !== undefined ? children : isData ? undefined : (data as VNodeChildren | undefined)
  if (tokens.length) {
    const classMap: Record<string, boolean> = {}
    for (const token of tokens) classMap[token] = true
    vdata.class = vdata.class ? { ...classMap, ...vdata.class } : classMap
  }
  return kids !== undefined ? h(tag, vdata, kids) : h(tag, vdata)
}
