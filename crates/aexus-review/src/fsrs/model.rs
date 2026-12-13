use super::now_millis;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FlashcardQuestionMode {
    Cloze,
    #[default]
    TitleToContent,
    ExcerptToComment,
    FrontBack,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReviewAlgorithm {
    #[default]
    Fsrs,
    Sm2,
}

impl ReviewAlgorithm {
    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "fsrs" | "fsrs5" | "fsrsv5" => Some(Self::Fsrs),
            "sm2" | "sm-2" => Some(Self::Sm2),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Fsrs => "fsrs",
            Self::Sm2 => "sm2",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReviewRating {
    Again = 1,
    Hard = 2,
    Good = 3,
    Easy = 4,
}

impl ReviewRating {
    pub const ALL: [ReviewRating; 4] = [
        ReviewRating::Again,
        ReviewRating::Hard,
        ReviewRating::Good,
        ReviewRating::Easy,
    ];

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Again),
            2 => Some(Self::Hard),
            3 => Some(Self::Good),
            4 => Some(Self::Easy),
            _ => None,
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "1" | "again" | "重来" => Some(Self::Again),
            "2" | "hard" | "困难" => Some(Self::Hard),
            "3" | "good" | "良好" => Some(Self::Good),
            "4" | "easy" | "简单" => Some(Self::Easy),
            _ => None,
        }
    }

    pub fn raw_value(self) -> i32 {
        self as i32
    }
}

impl Serialize for ReviewRating {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_i32(*self as i32)
    }
}

impl<'de> Deserialize<'de> for ReviewRating {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = i32::deserialize(deserializer)?;
        ReviewRating::from_i32(raw)
            .ok_or_else(|| serde::de::Error::custom(format!("invalid rating: {raw}")))
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FlashcardState {
    #[default]
    New = 0,
    Learning = 1,
    Review = 2,
    Relearning = 3,
}

impl FlashcardState {
    pub fn from_i32(v: i32) -> Self {
        match v {
            1 => Self::Learning,
            2 => Self::Review,
            3 => Self::Relearning,
            _ => Self::New,
        }
    }

    pub fn raw_value(self) -> i32 {
        self as i32
    }

    pub fn queue_priority(self) -> u8 {
        match self {
            Self::Relearning => 0,
            Self::Learning => 1,
            Self::Review => 2,
            Self::New => 3,
        }
    }
}

impl Serialize for FlashcardState {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_i32(*self as i32)
    }
}

impl<'de> Deserialize<'de> for FlashcardState {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = i32::deserialize(deserializer)?;
        Ok(FlashcardState::from_i32(raw))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub is_normalized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Flashcard {
    pub id: String,
    #[serde(rename = "studySetID")]
    pub study_set_id: String,
    #[serde(default = "default_deck_name")]
    pub deck_name: String,
    #[serde(rename = "sourceNodeID", default)]
    pub source_node_id: Option<String>,
    #[serde(rename = "sourceExcerptID", default)]
    pub source_excerpt_id: Option<String>,
    #[serde(rename = "documentID", default)]
    pub document_id: Option<String>,
    #[serde(default)]
    pub page_index: Option<i32>,
    #[serde(default)]
    pub highlight_rect: Option<CardRect>,
    #[serde(default)]
    pub question_mode: FlashcardQuestionMode,
    #[serde(default)]
    pub front_title: String,
    #[serde(default)]
    pub front_prompt: String,
    #[serde(default)]
    pub back_content: String,
    #[serde(default)]
    pub cloze_markup: String,
    #[serde(default)]
    pub is_question_manually_edited: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_answer_manually_edited: Option<bool>,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub color_index: i32,
    #[serde(default)]
    pub is_starred: bool,
    #[serde(default)]
    pub stability: f64,
    #[serde(default = "default_difficulty")]
    pub difficulty: f64,
    #[serde(default)]
    pub elapsed_days: f64,
    #[serde(default)]
    pub scheduled_days: f64,
    #[serde(default)]
    pub reps: i32,
    #[serde(default)]
    pub lapses: i32,
    #[serde(default)]
    pub state: FlashcardState,
    #[serde(default = "default_sm2_ease")]
    pub sm2_ease_factor: f64,
    #[serde(default)]
    pub sm2_interval: f64,
    /// Milliseconds since UNIX epoch (100% compatible with v3 Swift JSONEncoder `.millisecondsSince1970`)
    pub due_at: f64,
    #[serde(default)]
    pub last_reviewed_at: Option<f64>,
    pub created_at: f64,
}

fn default_deck_name() -> String {
    "默认卡片组".to_string()
}

fn default_difficulty() -> f64 {
    5.0
}

fn default_sm2_ease() -> f64 {
    2.5
}

impl Flashcard {
    pub fn new(
        study_set_id: impl Into<String>,
        deck_name: impl Into<String>,
        front_title: impl Into<String>,
        front_prompt: impl Into<String>,
        back_content: impl Into<String>,
    ) -> Self {
        let now_ms = now_millis();
        Self {
            id: Uuid::new_v4().to_string().to_uppercase(),
            study_set_id: study_set_id.into(),
            deck_name: deck_name.into(),
            source_node_id: None,
            source_excerpt_id: None,
            document_id: None,
            page_index: None,
            highlight_rect: None,
            question_mode: FlashcardQuestionMode::TitleToContent,
            front_title: front_title.into(),
            front_prompt: front_prompt.into(),
            back_content: back_content.into(),
            cloze_markup: String::new(),
            is_question_manually_edited: None,
            is_answer_manually_edited: None,
            image_path: None,
            tags: Vec::new(),
            color_index: 0,
            is_starred: false,
            stability: 0.0,
            difficulty: 5.0,
            elapsed_days: 0.0,
            scheduled_days: 0.0,
            reps: 0,
            lapses: 0,
            state: FlashcardState::New,
            sm2_ease_factor: 2.5,
            sm2_interval: 0.0,
            due_at: now_ms,
            last_reviewed_at: None,
            created_at: now_ms,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLog {
    pub id: String,
    #[serde(rename = "cardID")]
    pub card_id: String,
    #[serde(rename = "studySetID")]
    pub study_set_id: String,
    pub rating: ReviewRating,
    #[serde(default)]
    pub algorithm: ReviewAlgorithm,
    #[serde(default)]
    pub state_before: FlashcardState,
    #[serde(default)]
    pub stability_before: f64,
    #[serde(default)]
    pub stability_after: f64,
    #[serde(default)]
    pub difficulty_before: f64,
    #[serde(default)]
    pub difficulty_after: f64,
    #[serde(default)]
    pub scheduled_days: f64,
    #[serde(default = "default_duration_ms")]
    pub duration_ms: i32,
    pub reviewed_at: f64,
}

fn default_duration_ms() -> i32 {
    1500
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewSchedulePreview {
    pub rating: ReviewRating,
    pub algorithm: ReviewAlgorithm,
    pub updated_card: Flashcard,
    pub review_log: ReviewLog,
    pub interval_seconds: f64,
    pub scheduled_days: f64,
    pub formatted_interval: String,
    pub compact_english_interval: String,
    pub retrievability_before: f64,
    pub predicted_retrievability_at_due: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewUndoSnapshot {
    pub id: String,
    pub previous_card: Flashcard,
    pub updated_card: Flashcard,
    pub inserted_log: ReviewLog,
}
