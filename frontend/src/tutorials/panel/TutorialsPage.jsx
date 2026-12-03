import { useNavigate, useParams } from 'react-router-dom'
import TutorialBrowser from './TutorialBrowser.jsx'
import TutorialPackBanner from './TutorialPackBanner.jsx'
import './panel.css'

/**
 * The tutorials browser as a full page, at /tutorials and /tutorials/:id. It is the same browser as the side panel,
 * with a link you can bookmark or share and room for the screenshots.
 */
export default function TutorialsPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  return (
    <div className="tutorials-page">
      <h1>Tutorials</h1>
      <TutorialPackBanner />
      <TutorialBrowser selectedId={id} onSelect={(next) => navigate(`/tutorials/${next}`)} onBack={() => navigate('/tutorials')} />
    </div>
  )
}
