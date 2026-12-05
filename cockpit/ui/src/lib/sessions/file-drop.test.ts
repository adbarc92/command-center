import { afterEach, describe, expect, it } from 'vitest';
import { deliverDrop, dropText, FILE_DROP_EVENT } from './file-drop';

afterEach(() => {
  document.body.replaceChildren();
});

describe('the text a drop types', () => {
  it('is the paths, quoted where they have a space, one after another', () => {
    expect(dropText(['C:\\shots\\a.png'])).toBe('C:\\shots\\a.png');
    expect(dropText(['C:\\My shots\\a.png', 'D:\\b.png'])).toBe('"C:\\My shots\\a.png" D:\\b.png');
  });

  it('has no control characters, which a program would take for keys', () => {
    expect(dropText(['C:\\a\u001b[31m.png', 'x\ny'])).toBe('C:\\a[31m.png xy');
    expect(dropText(['\u0007'])).toBe('');
  });
});

describe('where a drop goes', () => {
  it('to a terminal pane, which is sent the text', () => {
    const pane = document.createElement('div');
    pane.dataset.testid = 'terminal-pane';
    const inner = pane.appendChild(document.createElement('canvas'));
    document.body.append(pane);
    const got: string[] = [];
    pane.addEventListener(FILE_DROP_EVENT, (e) => {
      got.push((e as CustomEvent<string>).detail);
      e.preventDefault();
    });
    expect(deliverDrop(inner, ['C:\\a b.png'])).toBe(true);
    expect(got).toEqual(['"C:\\a b.png"']);
  });

  it('into a text field, where its cursor is', () => {
    const field = document.body.appendChild(document.createElement('textarea'));
    field.value = 'look at  please';
    field.setSelectionRange(8, 8);
    let inputs = 0;
    field.addEventListener('input', () => inputs++);
    expect(deliverDrop(field, ['C:\\a.png'])).toBe(true);
    expect(field.value).toBe('look at C:\\a.png please');
    expect(inputs).toBe(1);
  });

  it('nowhere else, and not under a dialog', () => {
    const div = document.body.appendChild(document.createElement('div'));
    expect(deliverDrop(div, ['C:\\a.png'])).toBe(false);
    expect(deliverDrop(null, ['C:\\a.png'])).toBe(false);
    const field = document.body.appendChild(document.createElement('textarea'));
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    expect(deliverDrop(field, ['C:\\a.png'])).toBe(false);
    expect(field.value).toBe('');
    const inside = dialog.appendChild(document.createElement('textarea'));
    expect(deliverDrop(inside, ['C:\\a.png'])).toBe(true);
  });
});
