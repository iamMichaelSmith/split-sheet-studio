#include "ContributionTimelinePanel.h"

namespace
{
    class TimelineListCanvas final : public juce::Component
    {
    public:
        void paint(juce::Graphics& g) override
        {
            g.fillAll(juce::Colours::transparentBlack);
        }
    };
}

ContributionTimelinePanel::ContributionTimelinePanel()
{
    titleLabel.setText("Contribution Timeline", juce::dontSendNotification);
    titleLabel.setFont(juce::FontOptions(16.0f, juce::Font::bold));
    addAndMakeVisible(titleLabel);

    disclaimerLabel.setText("Record only — never sets ownership percentages.", juce::dontSendNotification);
    disclaimerLabel.setFont(juce::FontOptions(12.0f));
    addAndMakeVisible(disclaimerLabel);

    emptyLabel.setText("Mark who contributed what while the session is fresh.", juce::dontSendNotification);
    emptyLabel.setFont(juce::FontOptions(12.5f));
    addAndMakeVisible(emptyLabel);

    timeFieldLabel.setText("Session time", juce::dontSendNotification);
    contributorFieldLabel.setText("Contributor", juce::dontSendNotification);
    descriptionFieldLabel.setText("Contribution", juce::dontSendNotification);
    addAndMakeVisible(timeFieldLabel);
    addAndMakeVisible(contributorFieldLabel);
    addAndMakeVisible(descriptionFieldLabel);

    addAndMakeVisible(timeEditor);
    addAndMakeVisible(contributorEditor);
    addAndMakeVisible(descriptionEditor);
    addAndMakeVisible(addButton);
    addButton.addListener(this);

    listCanvas = std::make_unique<TimelineListCanvas>();
    listViewport.setViewedComponent(listCanvas.get(), false);
    listViewport.setScrollBarsShown(true, false);
    addAndMakeVisible(listViewport);

    styleEditor(timeEditor, "00:45");
    styleEditor(contributorEditor, "Artist / Producer");
    styleEditor(descriptionEditor, "Chorus melody", true);
}

void ContributionTimelinePanel::paint(juce::Graphics& g)
{
    auto bounds = getLocalBounds().toFloat().reduced(0.5f);
    g.setColour(palette.section.withAlpha(0.35f));
    g.fillRoundedRectangle(bounds, 12.0f);
    g.setColour(palette.fieldOutline.withAlpha(0.65f));
    g.drawRoundedRectangle(bounds, 12.0f, 1.2f);
}

void ContributionTimelinePanel::resized()
{
    auto area = getLocalBounds().reduced(14);
    titleLabel.setBounds(area.removeFromTop(22));
    area.removeFromTop(4);
    disclaimerLabel.setBounds(area.removeFromTop(18));
    area.removeFromTop(10);

    auto composer = area.removeFromBottom(118);
    auto labels = composer.removeFromTop(18);
    const auto gap = 8;
    const auto timeWidth = juce::jmax(88, labels.getWidth() / 5);
    const auto contributorWidth = juce::jmax(120, labels.getWidth() / 4);
    timeFieldLabel.setBounds(labels.removeFromLeft(timeWidth));
    labels.removeFromLeft(gap);
    contributorFieldLabel.setBounds(labels.removeFromLeft(contributorWidth));
    labels.removeFromLeft(gap);
    descriptionFieldLabel.setBounds(labels);

    composer.removeFromTop(4);
    auto fields = composer.removeFromTop(54);
    timeEditor.setBounds(fields.removeFromLeft(timeWidth));
    fields.removeFromLeft(gap);
    contributorEditor.setBounds(fields.removeFromLeft(contributorWidth));
    fields.removeFromLeft(gap);
    descriptionEditor.setBounds(fields);

    composer.removeFromTop(8);
    addButton.setBounds(composer.removeFromLeft(120).removeFromTop(32));

    area.removeFromBottom(10);
    emptyLabel.setBounds(area.removeFromTop(20));
    area.removeFromTop(6);
    listViewport.setBounds(area);

    const auto canvasWidth = juce::jmax(1, listViewport.getWidth() - 14);
    int y = 4;
    for (auto& row : rows)
    {
        auto card = juce::Rectangle<int>(0, y, canvasWidth, 56);
        auto inner = card.reduced(8, 6);
        row->timeLabel->setBounds(inner.removeFromLeft(72));
        inner.removeFromLeft(8);
        row->removeButton->setBounds(inner.removeFromRight(70).withHeight(28).withY(inner.getY() + 4));
        inner.removeFromRight(8);
        auto textArea = inner;
        row->contributorLabel->setBounds(textArea.removeFromTop(18));
        row->descriptionLabel->setBounds(textArea.removeFromTop(20));
        y += card.getHeight() + 6;
    }
    listCanvas->setSize(canvasWidth, juce::jmax(y + 4, listViewport.getHeight()));
}

void ContributionTimelinePanel::applyPalette(const ContributionTimelinePalette& nextPalette)
{
    palette = nextPalette;
    styleLabel(titleLabel);
    styleLabel(disclaimerLabel);
    styleLabel(emptyLabel);
    styleLabel(timeFieldLabel);
    styleLabel(contributorFieldLabel);
    styleLabel(descriptionFieldLabel);
    disclaimerLabel.setColour(juce::Label::textColourId, palette.secondaryText);
    emptyLabel.setColour(juce::Label::textColourId, palette.secondaryText);

    styleEditor(timeEditor, "00:45");
    styleEditor(contributorEditor, "Artist / Producer");
    styleEditor(descriptionEditor, "Chorus melody", true);

    addButton.setColour(juce::TextButton::buttonColourId, palette.accent);
    addButton.setColour(juce::TextButton::textColourOffId, juce::Colours::black);
    addButton.setColour(juce::TextButton::textColourOnId, juce::Colours::black);

    for (auto& row : rows)
    {
        styleLabel(*row->timeLabel);
        styleLabel(*row->contributorLabel);
        styleLabel(*row->descriptionLabel);
        row->descriptionLabel->setColour(juce::Label::textColourId, palette.secondaryText);
        row->removeButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->removeButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
    }

    repaint();
}

void ContributionTimelinePanel::syncFromStore(const ContributionTimelineStore& store)
{
    rebuildRows(store.getEntries());
}

void ContributionTimelinePanel::clearEditors()
{
    timeEditor.clear();
    contributorEditor.clear();
    descriptionEditor.clear();
}

void ContributionTimelinePanel::buttonClicked(juce::Button* button)
{
    if (button == &addButton)
    {
        ContributionTimelineEntry entry;
        entry.sessionTime = timeEditor.getText();
        entry.contributor = contributorEditor.getText();
        entry.description = descriptionEditor.getText();
        if (onAddEntry)
            onAddEntry(std::move(entry));
        clearEditors();
        return;
    }

    for (auto& row : rows)
    {
        if (button == row->removeButton.get() && onRemoveEntry)
        {
            onRemoveEntry(row->entryIndex);
            return;
        }
    }
}

void ContributionTimelinePanel::rebuildRows(const std::vector<ContributionTimelineEntry>& entries)
{
    for (auto& row : rows)
    {
        listCanvas->removeChildComponent(row->timeLabel.get());
        listCanvas->removeChildComponent(row->contributorLabel.get());
        listCanvas->removeChildComponent(row->descriptionLabel.get());
        listCanvas->removeChildComponent(row->removeButton.get());
    }
    rows.clear();

    emptyLabel.setVisible(entries.empty());

    for (int index = 0; index < static_cast<int>(entries.size()); ++index)
    {
        const auto& entry = entries[static_cast<size_t>(index)];
        auto row = std::make_unique<RowControls>();
        row->entryIndex = index;
        row->timeLabel = std::make_unique<juce::Label>();
        row->contributorLabel = std::make_unique<juce::Label>();
        row->descriptionLabel = std::make_unique<juce::Label>();
        row->removeButton = std::make_unique<juce::TextButton>("Remove");

        row->timeLabel->setText(entry.sessionTime, juce::dontSendNotification);
        row->timeLabel->setFont(juce::FontOptions(14.0f, juce::Font::bold));
        row->contributorLabel->setText(entry.contributor, juce::dontSendNotification);
        row->contributorLabel->setFont(juce::FontOptions(13.5f, juce::Font::bold));
        row->descriptionLabel->setText(entry.description, juce::dontSendNotification);
        row->descriptionLabel->setFont(juce::FontOptions(12.5f));

        styleLabel(*row->timeLabel);
        styleLabel(*row->contributorLabel);
        styleLabel(*row->descriptionLabel);
        row->descriptionLabel->setColour(juce::Label::textColourId, palette.secondaryText);

        row->removeButton->setColour(juce::TextButton::buttonColourId, palette.field);
        row->removeButton->setColour(juce::TextButton::textColourOffId, palette.primaryText);
        row->removeButton->addListener(this);

        listCanvas->addAndMakeVisible(*row->timeLabel);
        listCanvas->addAndMakeVisible(*row->contributorLabel);
        listCanvas->addAndMakeVisible(*row->descriptionLabel);
        listCanvas->addAndMakeVisible(*row->removeButton);
        rows.push_back(std::move(row));
    }

    resized();
    repaint();
}

void ContributionTimelinePanel::styleEditor(juce::TextEditor& editor, const juce::String& placeholder, bool multiLine)
{
    editor.setMultiLine(multiLine, true);
    editor.setReturnKeyStartsNewLine(multiLine);
    editor.setTextToShowWhenEmpty(placeholder, palette.placeholder);
    editor.setColour(juce::TextEditor::backgroundColourId, palette.field);
    editor.setColour(juce::TextEditor::outlineColourId, palette.fieldOutline);
    editor.setColour(juce::TextEditor::focusedOutlineColourId, palette.accent);
    editor.setColour(juce::TextEditor::textColourId, palette.fieldText);
    editor.setColour(juce::TextEditor::highlightedTextColourId, palette.fieldText);
    editor.setIndents(10, multiLine ? 8 : 8);
}

void ContributionTimelinePanel::styleLabel(juce::Label& label)
{
    label.setColour(juce::Label::textColourId, palette.primaryText);
    label.setJustificationType(juce::Justification::centredLeft);
}
