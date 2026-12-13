export const en = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('lang') !== 'zh'
export const t = (zh: string, english: string) => en ? english : zh
