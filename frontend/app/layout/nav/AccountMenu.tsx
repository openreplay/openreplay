import Project from '@/mstore/types/project';
import { PopoverPanel } from '@/ui/overlays/popover';
import { Tooltip } from '@/ui/overlays/tooltip';
import { Globe, Plus, Settings2, Smartphone } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import React, { type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

import { useStore } from 'App/mstore';
import { useModal } from 'Components/ModalContext';

import { NavItem } from './NavItem';
import './account-menu.css';
import { monogramOf } from './monogram';

const ProjectForm = React.lazy(
  () => import('Components/Client/Projects/ProjectForm'),
);

export function useSwitchProject() {
  const mstore = useStore();
  const {
    projectsStore,
    searchStore,
    searchStoreLive,
    aiFiltersStore,
    otelLogsStore,
    otelTracesStore,
  } = mstore;
  return (siteId: string) => {
    mstore.initClient();
    aiFiltersStore.clearFilters();
    otelLogsStore.reset();
    otelTracesStore.reset();
    projectsStore.setSiteId(siteId);
    searchStore.clearSearch();
    searchStore.clearList();
    searchStoreLive.clearSearch();
  };
}

// offsets, not rects: the menu opens with a scale animation
function centerCurrent(list: HTMLDivElement | null) {
  const row = list?.querySelector<HTMLElement>('.is-active');
  if (!list || !row) return;
  list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
}

interface AccountMenuProps {
  onPreferences: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactElement;
}

function AccountMenu({
  onPreferences,
  open,
  onOpenChange,
  children,
}: AccountMenuProps) {
  const { t } = useTranslation();
  const { projectsStore, userStore } = useStore();
  const { openModal, closeModal } = useModal();
  const switchProject = useSwitchProject();
  const { account } = userStore;
  const isAdmin = account.admin || account.superAdmin;
  const sites = projectsStore.list;
  const org = account.tenantName || account.name;

  const addProject = () => {
    projectsStore.initProject({});
    openModal(
      <React.Suspense fallback={null}>
        <ProjectForm
          onClose={(p: Project | null) => {
            closeModal();
            if (p?.projectId) switchProject(p.projectId.toString());
          }}
        />
      </React.Suspense>,
      { title: t('New Project') },
    );
  };

  const card = (
    <div className="m-account-menu">
      <div className="m-account-menu__head">
        <span className="m-nav__account-badge" aria-hidden="true">
          {monogramOf(org)}
        </span>
        <span className="m-nav__account-text">
          <span className="m-nav__account-name m-truncate">{org}</span>
          <span className="m-nav__account-org m-truncate">
            {t('{{count}} projects', { count: sites.length })}
          </span>
        </span>
      </div>

      <div
        className="m-account-menu__group m-account-menu__projects"
        role="group"
        aria-label={t('Projects')}
        ref={centerCurrent}
      >
        {sites.map((p) => (
          <NavItem
            key={p.id ?? p.host}
            icon={
              p.platform === 'web' ? (
                <Globe size={15} />
              ) : (
                <Smartphone size={15} />
              )
            }
            label={p.host}
            title={p.host}
            active={p.id === projectsStore.siteId}
            onClick={() => {
              if (p.id) switchProject(p.id);
              onOpenChange(false);
            }}
          />
        ))}
      </div>

      <div className="m-account-menu__group">
        <Tooltip
          title={
            isAdmin ? undefined : t('Only owners and admins can add projects')
          }
          side="right"
        >
          <span className="flex">
            <NavItem
              icon={<Plus size={15} />}
              label={t('New project')}
              disabled={!isAdmin}
              onClick={() => {
                addProject();
                onOpenChange(false);
              }}
            />
          </span>
        </Tooltip>
        <NavItem
          icon={<Settings2 size={15} />}
          label={t('Preferences')}
          onClick={() => {
            onPreferences();
            onOpenChange(false);
          }}
        />
      </div>
    </div>
  );

  return (
    <PopoverPanel
      content={card}
      open={open}
      onOpenChange={onOpenChange}
      placement="bottomLeft"
      className="m-account-root"
      sideOffset={4}
    >
      {children}
    </PopoverPanel>
  );
}

export default observer(AccountMenu);
