import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import en from './locales/en.json';
import zh from './locales/zh.json';

export const languages = [
    { code: 'zh', name: '简体中文' },
    { code: 'en', name: 'English' },
] as const;

// Match the native config and tray for regional tags and older saved preferences.
export function normalizeLanguageCode(code: string): 'zh' | 'en' {
    return /^zh(?:[-_.@]|$)/i.test(code?.trim()) ? 'zh' : 'en';
}

i18n.use(LanguageDetector).use(initReactI18next).init({
    resources: { zh: { translation: zh }, en: { translation: en } },
    supportedLngs: languages.map(({ code }) => code),
    detection: { convertDetectedLanguage: normalizeLanguageCode },
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
});

export default i18n;
