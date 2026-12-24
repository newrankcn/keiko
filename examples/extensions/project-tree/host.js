/** 在受管权限内读取当前已保存项目的数量。 */
export function activate({ tools, api, subscriptions }) {
  subscriptions.push(tools.register({
    id: 'count_projects',
    execute: async (_input, { signal }) => {
      const { items } = await api.projects.list({}, { signal })
      return { count: items.length }
    },
  }))
}
