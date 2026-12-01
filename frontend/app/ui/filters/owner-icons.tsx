import { Layers, UserRound, Users } from 'lucide-react';
import React from 'react';

export const OWNER_ICON: Record<'all' | 'team' | 'mine', React.ReactNode> = {
  all: <Layers size={13} />,
  team: <Users size={13} />,
  mine: <UserRound size={13} />,
};
