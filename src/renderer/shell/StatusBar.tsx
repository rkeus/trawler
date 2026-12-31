import { displayUrl } from '../state/format';
import { useApp } from '../state/AppProvider';

export function StatusBar() {
  const { model, api, dispatch } = useApp();

  async function stopPreview(): Promise<void> {
    await api.stopPreview().catch(() => undefined);
    // show what is really running, also when stopping failed
    const info = await api.currentPreview().catch(() => null);
    dispatch({ type: 'preview', info });
  }

  const job = model.job;
  return (
    <footer className="status">
      <span className={job ? 'live busy' : 'live'}>
        {job ? `${job.kind === 'analyze' ? 'Analyzing' : 'Downloading'} ${displayUrl(job.seedUrl)}` : 'Ready'}
      </span>
      <span>one job at a time</span>
      <span className="sp" />
      {model.preview && (
        <>
          <span title={model.preview.outputDir}>Preview running</span>
          <button type="button" className="btn sm" onClick={() => void stopPreview()}>
            Stop preview
          </button>
        </>
      )}
      <span>{model.info ? `v${model.info.version}` : ''}</span>
    </footer>
  );
}
