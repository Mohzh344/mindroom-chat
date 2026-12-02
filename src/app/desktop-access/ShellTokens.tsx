import { Fragment } from 'react';
import { tokenizeShellDisplay, type ShellDisplayToken } from './desktopAccessHelpers';
import * as css from './desktopAccess.css';

export function ShellTokens({ tokens }: { tokens: ShellDisplayToken[] }) {
  return tokens.map((token, index) => {
    switch (token.kind) {
      case 'tab':
        return (
          <span
            key={index}
            className={css.ShellTabToken}
            data-shell-tab="true"
            title={token.codePoint}
          >
            {token.text}
          </span>
        );
      case 'escaped':
        return (
          <span
            key={index}
            className={css.ShellEscapeToken}
            data-shell-escape="true"
            title={token.codePoint}
          >
            {token.text}
          </span>
        );
      case 'nonAscii':
        return (
          <span
            key={index}
            className={css.ShellNonAsciiChar}
            data-shell-non-ascii="true"
            title={token.codePoint}
          >
            {token.text}
          </span>
        );
      case 'text':
        return <Fragment key={index}>{token.text}</Fragment>;
    }
  });
}

export function ShellTokenizedText({ value }: { value: string }) {
  return <ShellTokens tokens={tokenizeShellDisplay(value).tokens} />;
}
