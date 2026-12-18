from pathlib import Path
p = Path('/home/aoi/bishe/dockerdemo/web/js/components/chat-stream.js')
s = p.read_text()
a = """  if (message.role === 'user') {
    return el(
      'div',
      { class: 'msg msg--user' },
      el('div', { class: 'msg__bubble', text: message.text }),
    );
  }"""
b = """  if (message.role === 'user') {
    const children = [el('div', { class: 'msg__bubble', text: message.text })];
    if (message.pending) children.push(el('div', { class: 'msg__pending', text: '仍在發送中' }));
    return el('div', { class: 'msg msg--user' }, ...children);
  }"""
assert a in s, 'anchor missing'
p.write_text(s.replace(a, b, 1))
print('OK')
