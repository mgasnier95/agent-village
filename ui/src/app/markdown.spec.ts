import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('renders a uhike PR body', () => {
    const html = renderMarkdown(
      [
        'AB#42',
        '',
        '<!--- PR Title expected -->',
        '## :speech_balloon: Description',
        '',
        'Le menu propose **Mon profil** et `logout()`.',
        '',
        '- un',
        '- [ ] case',
        '',
        '| Changement | Ce que ça apporte |',
        '| --- | --- |',
        '| A | B |',
      ].join('\n'),
    );
    expect(html).not.toContain('PR Title expected');
    expect(html).toContain('<h2>💬 Description</h2>');
    expect(html).toContain('<strong>Mon profil</strong>');
    expect(html).toContain('<code>logout()</code>');
    expect(html).toContain('<li>un</li>');
    expect(html).toContain('☐');
    expect(html).toContain('<th>Changement</th>');
    expect(html).toContain('<td>B</td>');
  });

  it('escapes HTML from the text', () => {
    const html = renderMarkdown('<script>alert(1)</script> [x](javascript:alert(1))');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript');
  });
});
