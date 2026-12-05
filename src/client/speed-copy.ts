import { useCallback, useSyncExternalStore } from 'react'

export const SPEED_COPY = {
  en: {
    label: 'Speed', back: 'Back to model options', normal: 'Normal', fast: 'Fast', ultrafast: 'UltraFast',
    unavailable: 'UltraFast unavailable',
    fastNote: 'Fast may use more plan allowance.',
    ultraNote: 'UltraFast may use substantially more plan allowance and requires plan or workspace eligibility.',
    allowUltra: 'Show UltraFast options',
    allowUltraNote: 'Off by default. Enabling exposes UltraFast for eligible models; it does not select it or grant access. UltraFast may use substantially more of your plan allowance.',
    selectFailed: 'Could not change ChatGPT speed',
    saveFailed: 'Could not save the UltraFast setting',
    stale: 'The model or its available speeds changed. Reopen the menu and try again.',
  },
  zh: {
    label: '速度', back: '返回模型设置', normal: '标准', fast: 'Fast', ultrafast: 'UltraFast',
    unavailable: 'UltraFast 不可用',
    fastNote: 'Fast 可能消耗更多套餐额度。',
    ultraNote: 'UltraFast 可能消耗显著更多的套餐额度，且需要符合套餐或工作区的使用条件。',
    allowUltra: '显示 UltraFast 选项',
    allowUltraNote: '默认关闭。开启后仅为适用模型显示 UltraFast，不会自动切换，也不会授予使用权限。UltraFast 可能消耗显著更多的套餐额度。',
    selectFailed: '无法切换 ChatGPT 速度',
    saveFailed: '无法保存 UltraFast 设置',
    stale: '当前模型或可用速度已变化，请重新打开菜单后再试。',
  },
} as const

const FALLBACK = 'en'

export interface SpeedLocale {
  getSnapshot(): { active: string }
  subscribe(listener: () => void): () => void
}

/** Locale is optional: an older shell must not prevent the sign-in card mounting. */
export function useSpeedCopy(locale?: SpeedLocale) {
  const subscribe = useCallback((listener: () => void) => locale?.subscribe(listener) ?? (() => {}), [locale])
  const getSnapshot = useCallback(() => {
    const active = locale?.getSnapshot().active
    return typeof active === 'string' ? active : globalThis.document?.documentElement.lang || FALLBACK
  }, [locale])
  const language = useSyncExternalStore(subscribe, getSnapshot, () => FALLBACK)
  return /^zh(?:-|$)/i.test(language) ? SPEED_COPY.zh : SPEED_COPY.en
}
