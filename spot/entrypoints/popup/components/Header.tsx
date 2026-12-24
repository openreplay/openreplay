import type { Component } from "solid-js";
import orLogo from "~/assets/orSpot.svg";
import {
  HomePageSvg,
  SlackSvg,
  SettingsSvg,
} from "../Icons";
import { settingsStore } from "~/utils/storage";

interface HeaderProps {
  openSettings: () => void;
}

const Header: Component<HeaderProps> = (props) => {
  const openHomePage = async () => {
    const settings = await settingsStore.getValue();
    return window.open(`${settings.ingestPoint}/spots`, "_blank");
  };

  const openOrSite = () => {
    window.open("https://openreplay.com", "_blank");
  };

  return (
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="flex items-center gap-1 cursor-pointer hover:opacity-50"
        onClick={openOrSite}
      >
        <img src={orLogo} class="w-5" alt="OpenReplay Spot" />
        <div class="text-neutral-600">
          <span class="text-lg font-semibold text-black">OpenReplay Spot</span>
        </div>
      </button>

      <div class="ml-auto flex items-center gap-2">
        <div class="text-sm tooltip tooltip-bottom" data-tip="My Spots">
          <button
            type="button"
            aria-label="My Spots"
            class="block cursor-pointer p-2 hover:bg-indigo-lightest rounded-full"
            onClick={openHomePage}
          >
            <HomePageSvg />
          </button>
        </div>

        <div
          class="text-sm tooltip tooltip-bottom"
          data-tip="Get help on Slack"
        >
          <a
            href="https://join.slack.com/t/openreplay/shared_invite/zt-2brqlwcis-k7OtqHkW53EAoTRqPjCmyg"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Get help on Slack"
          >
            <div class="cursor-pointer p-2 hover:bg-indigo-lightest rounded-full">
              <SlackSvg />
            </div>
          </a>
        </div>

        <div class="text-sm tooltip tooltip-bottom" data-tip="Settings">
          <button
            type="button"
            aria-label="Settings"
            class="block cursor-pointer p-2 hover:bg-indigo-lightest rounded-full"
            onClick={props.openSettings}
          >
            <SettingsSvg />
          </button>
        </div>
      </div>
    </div>
  );
};

export default Header;
