export function App() {
  return (
    <main className="app-shell" data-testid="app-shell">
      <header className="app-header">
        <span className="eyebrow">MEOWQUIZ</span>
        <h1 className="display">Своя игра</h1>
        <p className="muted">Викторина для 2–5 команд. Выберите набор и начните игру.</p>
      </header>
      <section className="card">
        <p className="caption">ЗАПУСК ИГРЫ</p>
        <p className="body">Wave 0: каркас приложения. Игровые экраны — Wave 2.</p>
        <button type="button" className="button-primary">
          Начать игру
        </button>
      </section>
      <footer className="app-footer">
        <span className="hint">alxnko.dev</span>
      </footer>
    </main>
  );
}
