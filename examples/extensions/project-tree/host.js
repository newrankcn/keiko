/** 在受管权限内读取当前已保存项目的数量。 */
export function activate({ tools, api }) {
  tools.register({
    id: 'count_projects',
    description: '统计在 Keiko 中保存的项目数量',
    effect: 'read',
    parameters: { type: 'object', additionalProperties: false },
    execute: async (_input, { signal }) => {
      const { items } = await api.projects.list({}, { signal })
      return { count: items.length }
    },
  })
}
