import { ThemeModeSelector } from '../../ui/ThemeToggle.js'

/** 管理当前界面的本地主题；选择立即生效，不依赖 Gateway 权限或连接。 */
export function AppearanceSettingsView() {
  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="border-b border-border px-3 py-4 sm:px-6">
        <h1 className="text-[15px] font-semibold">外观</h1>
        <p className="mt-1 text-[12px] text-muted-foreground">主题偏好保存在当前设备，不随账号同步。</p>
      </div>
      <div className="mx-auto w-full max-w-3xl p-3 sm:p-6">
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-3 shadow-[var(--shadow-keiko-sm)] sm:p-5" aria-labelledby="appearance-theme-heading">
          <div>
            <h2 id="appearance-theme-heading" className="text-[14px] font-semibold">主题</h2>
            <p className="mt-1 text-[12px] text-muted-foreground">使用浅色、深色，或自动跟随系统外观。</p>
          </div>
          <ThemeModeSelector className="w-full grid-cols-1 sm:w-auto sm:grid-cols-3" />
        </section>
      </div>
    </div>
  )
}
