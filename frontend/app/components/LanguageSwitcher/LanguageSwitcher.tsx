import { Button, Dropdown, MenuProps, Typography } from 'antd';
import { ChevronDown } from 'lucide-react';
import React from 'react';
import { useTranslation } from 'react-i18next';

const langs = [
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'Français' },
  { code: 'es', label: 'Español' },
  { code: 'ru', label: 'Русский' },
  { code: 'uk', label: 'Українська' },
  { code: 'zh', label: '简体中文' },
  { code: 'ko', label: '한국어' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'ja', label: '日本語' },
];
const langLabels = {
  en: 'English',
  fr: 'Français',
  es: 'Español',
  ru: 'Русский',
  uk: 'Українська',
  zh: '中國人',
  ko: '한국어',
  tr: 'Türkçe',
  ja: '日本語',
};

function LanguageSwitcher() {
  const { i18n } = useTranslation();
  const [selected, setSelected] = React.useState(i18n.language);

  const onChange = (val: string) => {
    setSelected(val);
  };
  const pending = React.useRef<string | null>(null);
  const handleChangeLanguage = () => {
    localStorage.setItem('i18nextLng', selected);
    // Locale chunks load at different speeds, so a slower earlier request must
    // not be the one that wins.
    pending.current = selected;
    void i18n.changeLanguage(selected).then(() => {
      if (pending.current !== selected)
        void i18n.changeLanguage(pending.current!);
    });
  };

  const menuItems: MenuProps['items'] = langs.map((lang) => ({
    key: lang.code,
    label: (
      <div key={lang.code} className="py-1! flex items-center gap-2">
        <Typography className="capitalize!">{lang.label}</Typography>
      </div>
    ),
  }));

  return (
    <div className={'flex flex-col gap-2 align-start p-4 md:p-0'}>
      <div className="flex flex-row gap-2">
        <Dropdown
          menu={{
            items: menuItems,
            selectable: true,
            defaultSelectedKeys: [i18n.language],
            style: {
              maxHeight: 500,
              overflowY: 'auto',
            },
            onClick: (e) => onChange(e.key),
          }}
        >
          <Button>
            <div className={'flex justify-between items-center gap-8'}>
              <span>{langLabels[selected]}</span>
              <ChevronDown size={14} />
            </div>
          </Button>
        </Dropdown>
        <Button className={'w-fit!'} onClick={handleChangeLanguage}>
          {i18n.t('Update')}
        </Button>
      </div>
    </div>
  );
}

export default LanguageSwitcher;
