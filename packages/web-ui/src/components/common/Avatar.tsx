import React from 'react';
import { RokBotLivingAvatar, type LivingAvatarProps } from './LivingAvatar';

export type AvatarProps = LivingAvatarProps;

export const Avatar: React.FC<AvatarProps> = (props) => <RokBotLivingAvatar {...props} />;
